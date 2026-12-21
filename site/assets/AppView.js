const svgPaths = {
  comment:'<path d="M20 12a8 8 0 0 1-11.5 7.2L4 20l1-4.2A8 8 0 1 1 20 12z"/><path d="M9 11h6M9 14h4"/>',
  refresh:'<path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/>', info:'<circle cx="12" cy="12" r="9"/><path d="M12 11v5.5M12 7.6v.4"/>', paperclip:'<path d="m20 11.5-7.8 7.8a5 5 0 0 1-7.1-7.1l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4l7.8-7.8"/>', file:'<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>', download:'<path d="M12 4v11m-5-5 5 5 5-5M5 20h14"/>', eye:'<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>', upload:'<path d="M12 20V9m-5 5 5-5 5 5M5 4h14"/>',
  grip:'<circle cx="9" cy="5" r="1"/><circle cx="15" cy="5" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="9" cy="19" r="1"/><circle cx="15" cy="19" r="1"/>',
  moon:'<path d="M20.7 13A9 9 0 0 1 11 3.3 9 9 0 1 0 20.7 13Z"/>',monitor:'<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8M12 17v4"/>',
  left:'<path d="m14 6-6 6 6 6"/>',right:'<path d="m10 6 6 6-6 6"/>',
  sun:'<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1"/>',
  command:'<path d="M9 7V5a2 2 0 1 0-2 2h10a2 2 0 1 0-2-2v14a2 2 0 1 0 2-2H7a2 2 0 1 0 2 2V7"/>',
  records:'<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M9 8h6M9 12h6M9 16h4"/>',
  lock:'<rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
  home:'<path d="M3 10.5 12 3l9 7.5v9a1.5 1.5 0 0 1-1.5 1.5H15v-6H9v6H4.5A1.5 1.5 0 0 1 3 19.5z"/>',
  work:'<path d="m5 12 4 4L19 6"/>', search:'<circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/>', filter:'<path d="M4 5h16l-6 7v6l-4 2v-8z"/>',
  sort:'<path d="M8 6h9M8 12h7M8 18h5"/><path d="m4 4-2 2 2 2M2 6v12"/>', group:'<rect x="4" y="5" width="16" height="4" rx="1"/><rect x="4" y="15" width="16" height="4" rx="1"/>',
  settings:'<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1-2.8 2.8-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.6V21h-4v-.1a1.7 1.7 0 0 0-1-1.6 1.7 1.7 0 0 0-1.9.3l-.1.1L4.2 17l.1-.1a1.7 1.7 0 0 0 .3-1.9A1.7 1.7 0 0 0 3 14H3v-4h.1a1.7 1.7 0 0 0 1.6-1 1.7 1.7 0 0 0-.3-1.9L4.2 7 7 4.2l.1.1a1.7 1.7 0 0 0 1.9.3A1.7 1.7 0 0 0 10 3h4a1.7 1.7 0 0 0 1 1.6 1.7 1.7 0 0 0 1.9-.3l.1-.1L19.8 7l-.1.1a1.7 1.7 0 0 0-.3 1.9 1.7 1.7 0 0 0 1.6 1h.1v4H21a1.7 1.7 0 0 0-1.6 1z"/>',
  plus:'<path d="M12 5v14M5 12h14"/>', close:'<path d="m6 6 12 12M18 6 6 18"/>', import:'<path d="M12 3v12m-4-4 4 4 4-4"/><path d="M5 20h14"/>', export:'<path d="M12 21V9m-4 4 4-4 4 4"/><path d="M5 4h14"/>',
  trash:'<path d="M4 7h16M9 7V4h6v3m-9 0 1 14h10l1-14M10 11v6m4-6v6"/>', menu:'<path d="M4 7h16M4 12h16M4 17h16"/>', chevron:'<path d="m8 10 4 4 4-4"/>', edit:'<path d="m4 20 4.5-1 10-10-3.5-3.5-10 10zM14 6l3.5 3.5"/>', board:'<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M8 4v16M8 10h13"/>', people:'<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8"/>', copy:'<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  bell:'<path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4"/>', more:'<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>', columns:'<path d="M4 5h16v14H4zM9 5v14M15 5v14"/>', calendar:'<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 10h18"/>', layout:'<rect x="3" y="3" width="8" height="8" rx="1"/><rect x="13" y="3" width="8" height="8" rx="1"/><rect x="3" y="13" width="8" height="8" rx="1"/><rect x="13" y="13" width="8" height="8" rx="1"/>', list:'<path d="M8 6h13M8 12h13M8 18h13"/><circle cx="4" cy="6" r="1"/><circle cx="4" cy="12" r="1"/><circle cx="4" cy="18" r="1"/>', archive:'<path d="M3 6h18v4H3zM5 10v10h14V10M10 14h4"/>', star:'<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.2l-5.6 3 1.1-6.2L3 9.6l6.2-.9z"/>', user:'<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>'
};
Object.assign(svgPaths, {
  text:'<path d="M5 6h14M12 6v13"/>', hash:'<path d="M9 4 7 20M17 4l-2 16M4 9h16M3 15h16"/>',
  tag:'<path d="M3 12V4h8l10 10-8 8z"/><circle cx="7.5" cy="8.5" r="1.2"/>', dropdown:'<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m9 11 3 3 3-3"/>',
  checkbox:'<rect x="4" y="4" width="16" height="16" rx="3"/><path d="m8 12 3 3 5-6"/>', flag:'<path d="M5 21V4h11l-2 4 2 4H5"/>',
  mail:'<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/>', phone:'<path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2"/>',
  link:'<path d="M10 14a4 4 0 0 0 6 0l3-3a4 4 0 0 0-6-6l-1 1"/><path d="M14 10a4 4 0 0 0-6 0l-3 3a4 4 0 0 0 6 6l1-1"/>',
  hide:'<path d="m3 3 18 18M10.6 6.1A9.8 9.8 0 0 1 12 6c5 0 9 6 9 6a17 17 0 0 1-3 3.5M6.6 6.6A17 17 0 0 0 3 12s4 6 9 6a9 9 0 0 0 4-1"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/>',
  database:'<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5"/><path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/>',
  swap:'<path d="M7 7h13l-4-4M17 17H4l4 4"/>', external:'<path d="M14 4h6v6M20 4l-9 9"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>', expand:'<path d="M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7"/>', arrowUp:'<path d="M12 19V5m-6 6 6-6 6 6"/>', arrowDown:'<path d="M12 5v14m-6-6 6 6 6-6"/>', move:'<path d="m9 5-5 7 5 7M15 5l5 7-5 7"/>'
});
const columnTypeIcons = { text:"text", number:"hash", status:"tag", dropdown:"dropdown", checkbox:"checkbox", priority:"flag", owner:"user", date:"calendar", email:"mail", phone:"phone", link:"link", group:"group", files:"paperclip", connect:"link", mirror:"copy" };
const icon = (name) => `<svg class="icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${svgPaths[name]||svgPaths.board}</svg>`;

// Label colours offered for Status, Priority and Dropdown options (the app's pill tones).
const LABEL_COLORS = Object.freeze([["#3b82f6","Blue"],["#12a594","Teal"],["#1f9d61","Green"],["#c7900f","Amber"],["#ea6c1b","Orange"],["#e5484d","Red"],["#d6409f","Pink"],["#8e4ec6","Purple"],["#64748b","Slate"],["#8b8d98","Grey"]]);
const HEX_COLOR = /^#[0-9a-f]{6}$/i;
const VIEW_TYPES = Object.freeze([["table","Table","layout"],["list","List","list"],["kanban","Kanban board","board"],["calendar","Calendar","calendar"]]);
// The pill tones as colours (for full-cell labels) and readable text on them (WCAG contrast: white or near-black).
// Default label colours: the JARC colour language (teal, gold, red, blue-grey, green, purple); see jarc-theme.css.
const TONE_HEX = Object.freeze({ blue: "#3b82f6", teal: "#00a5a8", green: "#08ab4b", amber: "#d39e1a", orange: "#ea6c1b", red: "#e5484d", pink: "#d6409f", purple: "#7c5cbf", slate: "#64748b", gray: "#8b8d98" });
const luminance = (hex) => { const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const contrast = (a, b) => { const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };
const readableOn = (bg) => (contrast(bg, "#ffffff") >= contrast(bg, "#17191d") ? "#ffffff" : "#17191d");
// What each column type is for — shown from the header's "i" button when the column has no description of its own.
const COLUMN_GUIDANCE = Object.freeze({
  text: "Click a cell and type. Enter saves, Esc cancels.", number: "Numbers only. Click a cell to edit; large numbers are shown with separators.",
  status: "Track progress: click a cell to choose a status. Rename labels or change their colours with Edit labels.",
  priority: "How urgent each item is: click a cell to choose a priority.", dropdown: "Choose from this column's list. Click a cell to pick a value.",
  checkbox: "Click (or press Space) to tick or untick. Saved straight away.", owner: "Who's responsible: click a cell to assign one or more colleagues.",
  date: "Click a cell to pick a date.", email: "An email address. The envelope icon starts an email.", phone: "A phone number. The phone icon starts a call.",
  link: "A web address (http or https). The arrow icon opens it in a new tab.", group: "Puts the record in one of this board's groups.",
  files: "Attach PDFs and images (JPEG, PNG, WebP), up to 10 MB each. Click a cell to add, preview, download or remove files."
});
const EMPTY_HINT = Object.freeze({ status: "Select", priority: "Select", dropdown: "Select", owner: "Assign", date: "Set date", text: "Add text", number: "Add number", email: "Add email", phone: "Add phone", link: "Add link", files: "Add files" });
// Formatters are expensive to create (tens of µs each) and a large board formats thousands of cells: create once.
const FORMATS = Object.freeze({
  date: new Intl.DateTimeFormat("en", { month: "short", day: "numeric", year: "numeric" }),
  number: new Intl.NumberFormat(undefined, { maximumFractionDigits: 10 }),
  stamp: new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }),
  time: new Intl.DateTimeFormat("en", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
});
const DATE_CACHE = new Map(); // "2026-10-05" → "Oct 5, 2026" (bounded)

class AppView {
  // preAuth: nothing personal is shown until an authenticated app renders (Appearance.js); appearanceOwner: the JARC
  // user ID the server confirmed, whose cached appearance may be shown while the app loads.
  constructor(root) { this.root = root; this.preAuth = true; this.appearanceOwner = null; }
  applyDisplay(model) {
    const systemDark = typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches;
    document.documentElement.dataset.theme = model.settings.theme === "system" ? (systemDark ? "dark" : "light") : model.settings.theme;
    document.documentElement.dataset.icons=model.settings.showIcons?"on":"off";
    document.documentElement.dataset.fontSize = model.settings.fontSize;
    document.documentElement.dataset.contrast = model.settings.highContrast ? "high" : "normal";
    // Animations are on by default; only the device's own "reduce motion" accessibility setting turns them off.
    document.documentElement.dataset.motion = "system";
    document.documentElement.dataset.stickyColumn = model.settings.stickyFirstColumn ? "on" : "off";
    document.documentElement.style.setProperty("--accent", model.settings.accentColor);
    document.documentElement.style.setProperty("--focus", model.settings.accentColor);
  }
  render(model) {
    this.model=model; this.preAuth=false; this.applyDisplay(model);
    document.documentElement.dataset.density = model.settings.density;
    // The full layout always renders. A new shared server starts with no workspaces (local mode always has at least
    // one): the sidebar and main area then show the "create your first workspace" state (see noWorkspaces).
    // An app module (AppModules.js, e.g. Fabric Data) open: the module layout, marked with data attributes (the shell's class
    // stays "app-shell"): no workspace tree, primary navigation as a drawer, the module filling the rest of the viewport.
    const mod = this.moduleFor(model), layout = mod ? ` data-layout="module" data-module="${this.attr(mod.id)}"` : "";
    this.root.innerHTML = `<div class="app-shell"${layout}>${this.sidebar(model, { module: mod })}<div class="nav-backdrop" aria-hidden="true"></div><main class="workspace">${this.topbar(model, { module: mod })}${this.content(model)}</main></div><input id="import-file" class="sr-only" type="file" accept="application/json,.json,text/csv,.csv" data-action="import-file"><input id="avatar-file" class="sr-only" type="file" accept="image/png,image/jpeg,image/webp" data-action="avatar-file"><div id="overlay-root"></div>`;
    this.afterRender(model);
  }

  // Microsoft Entra ID sign-in page (resource mode with AUTH_MODE=entra). No password field: Microsoft handles sign-in.
  renderEntraGate(state, model, { busy = false, signingOut = false, message = "", claim = false, saving = "" } = {}) {
    // Never a personal appearance before sign-in (a shared computer shows the next person neutral JARC Light).
    this.preAuth = true; this.appearanceOwner = null;
    if (this.applyNeutralAppearance) this.applyNeutralAppearance(); else if (model) this.applyDisplay(model);
    const screens = {
      "signed-out": ["Sign in to JARC Database", "Use your Microsoft 365 work account to open your workspaces.", "entra-sign-in", "Sign in with Microsoft"],
      expired: ["Your session has expired", "For your security you've been signed out. Sign in again to continue — changes that weren't saved need to be made again.", "entra-sign-in", "Sign in again"],
      denied: ["You don't have access", "Your Microsoft account isn't allowed to use JARC Database, or your JARC account is disabled. Contact a JARC administrator, or use a different account.", "entra-sign-out", "Use a different account"],
      pending: ["Waiting for approval", "You're signed in, but a JARC administrator still has to approve your account and give you access to a workspace. Try again later, or contact your JARC administrator.", "entra-sign-out", "Sign out"],
      error: ["Microsoft sign-in isn't available", message || "Try again in a moment.", "entra-sign-in", "Try again"]
    };
    const [title, base, action, label] = screens[state] || screens["signed-out"];
    // PE-3: after Lock, a change that couldn't be saved is still only in this page; signing in reloads it, so say so.
    const lost = state === "signed-out" && AppView.failedEditPending(model);
    // FU-LOCK-IN-FLIGHT: a manual Lock while a save was on its way (AppController.lockSavingState): what is known, no value shown.
    // Only on the Lock screen ("signed-out"); a refused or unanswered save is `lost` below, in its own words.
    const sent = state !== "signed-out" || lost ? "" : {
      sending: " A change was still being sent when you locked, and locking didn't cancel it. This screen will say whether it was saved once the server answers.",
      saved: " The change that was still being sent when you locked was saved.",
      refused: " The server refused a change that was still being sent when you locked: it was not saved.",
      unknown: " JARC can't tell from this screen whether the change that was still being sent when you locked was saved: check the board after you sign in."
    }[saving] || "";
    const text = !lost ? base + sent : model.storage?.unconfirmed
      ? `${base} JARC couldn't confirm whether a change you made was saved. It will be lost from this page when you sign in: check the board before making it again.`
      : `${base} A change you made couldn't be saved and will be lost when you sign in: it is discarded, not saved.`;
    const logo = `<svg class="entra-ms-logo" viewBox="0 0 21 21" aria-hidden="true" focusable="false"><rect x="1" y="1" width="9" height="9" fill="#f25022"/><rect x="11" y="1" width="9" height="9" fill="#7fba00"/><rect x="1" y="11" width="9" height="9" fill="#00a4ef"/><rect x="11" y="11" width="9" height="9" fill="#ffb900"/></svg>`;
    const working = signingOut ? "Signing you out…" : "Redirecting to Microsoft…";
    this.root.innerHTML = `<main class="entra-login" data-state="${this.attr(state)}"><section class="entra-card" aria-labelledby="entra-title"><div class="entra-brand"><span class="entra-mark" aria-hidden="true">J</span><span>JARC Database</span></div><h1 id="entra-title">${this.escape(title)}</h1><p class="entra-text">${this.escape(text)}</p><div class="entra-status" role="status" aria-live="polite">${busy ? `<span class="entra-spinner" aria-hidden="true"></span>${this.escape(working)}` : ""}</div><button type="button" class="entra-button" data-action="${this.attr(action)}" ${busy ? "disabled aria-busy=\"true\"" : ""}>${action === "entra-sign-in" ? logo : ""}<span>${this.escape(label)}</span></button>${state === "pending" && claim ? `<button type="button" class="entra-button entra-secondary" data-action="acct-claim"><span>Set up as Super Admin</span></button>` : ""}<p class="entra-note">Secured by Microsoft Entra ID. JARC never sees or stores your password.</p></section></main><div id="overlay-root"></div>`;
  }

  renderLogin(auth, model) {
    // Local / development sign-in (not Microsoft): a device-only sign-in with its own appearance buttons — unchanged.
    this.preAuth = false;
    this.applyDisplay(model);
    const username=auth.draftUsername??auth.rememberedUsername;
    this.root.innerHTML=`<main class="login-shell login-redesign"><header class="login-top"><a class="login-wordmark" href="#login-form" aria-label="JARC — jump to sign in"><span class="brand-mark">J</span><span><strong>JARC</strong><small>Operations Database</small></span></a><div class="login-theme" role="group" aria-label="Sign-in appearance">${[["light","sun"],["dark","moon"],["system","monitor"]].map(([t,ic])=>`<button type="button" data-action="login-theme-choice" data-theme="${t}" aria-label="${this.cap(t)} theme" aria-pressed="${model.settings.theme===t}">${icon(ic)}</button>`).join("")}</div></header>
      <div class="login-stage"><section class="login-story" aria-labelledby="login-story-title"><div class="login-story-copy"><span class="login-kicker"><i></i> Operations, in sync</span><h1 id="login-story-title">Your work.<br><span>Connected.</span></h1><p>Bring every record, board and next step<br>into one beautifully organized workspace.</p></div><div class="login-art" aria-hidden="true"><div class="art-coordinate-grid"></div><div class="art-halo"></div><div class="art-ring ring-one"></div><div class="art-ring ring-two"></div><div class="art-ring ring-three"></div><div class="art-core"><span>J</span><i></i></div><div class="art-node node-one">${icon("board")}</div><div class="art-node node-two">${icon("records")}</div><div class="art-node node-three">${icon("work")}</div><span class="art-dot dot-one"></span><span class="art-dot dot-two"></span></div><div class="login-story-footer"><span class="story-rule"></span><span>One place for every moving part.</span></div></section>
      <section class="login-panel" aria-labelledby="signin-title"><div class="login-form-wrap"><div class="login-form-eyebrow"><span></span> Your workspace awaits</div><div class="login-form-heading"><h2 id="signin-title">Welcome back.</h2><p>${auth.lockedScreen?"Unlock your workspace to pick up where you left off.":"A little focus. A lot of possibilities. Sign in to continue."}</p></div><form id="login-form" class="login-form" data-action="login-form">${auth.error?`<div id="login-error" class="login-error" role="alert">${icon("lock")}<span>${this.escape(auth.error)}</span></div>`:""}<div class="login-field"><label for="login-username">Username</label><input id="login-username" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" required value="${this.escape(username)}" placeholder="Your username" ${username?"":"autofocus"} ${auth.error?'aria-describedby="login-error"':""}></div><div class="login-field"><label for="login-password">Password</label><div class="password-field"><input id="login-password" name="password" type="password" autocomplete="current-password" required placeholder="Your password" data-action="password-input" aria-describedby="caps-warning${auth.error?" login-error":""}" ${username?"autofocus":""}><button type="button" data-action="toggle-password" aria-label="Show password" aria-controls="login-password" aria-pressed="false">Show</button></div><small id="caps-warning" class="caps-warning" role="status" hidden>Caps Lock is on.</small></div><div class="login-options"><label><input type="checkbox" name="rememberUsername" ${(auth.draftRememberUsername??Boolean(auth.rememberedUsername))?"checked":""}><span>Remember my username</span></label><label><input type="checkbox" name="rememberSession" ${auth.draftRememberSession?"checked":""}><span>Keep me signed in <small>Use only on your personal device.</small></span></label></div><button class="button primary login-submit" type="submit" ${auth.lockSeconds?"disabled":""}><span>${auth.lockSeconds?"Try again in "+auth.lockSeconds+"s":auth.lockedScreen?"Unlock workspace":"Sign in"}</span>${icon("right")}</button><details class="login-help"><summary>Need help signing in?</summary><p>Use the username and password provided for this workspace. Check Caps Lock or use Show to check your password. If you don't know your credentials, contact the person who set up JARC.</p></details></form><div class="login-local-note">${icon("records")}<span>Your work is saved in this browser.<br><strong>Use this device to continue where you left off.</strong></span></div></div></section></div><footer class="login-bottom"><span>JARC / Operations Database</span><span>Your workspace. Your momentum.</span></footer></main>`;
    requestAnimationFrame(()=>this.root.querySelector('[autofocus]')?.focus());
  }

  // System Health and the People directory are not in this navigation: they open from Developer → Administration
  // (ApiTokensPanel.ADMIN_LINKS), with the same pages, routes and permissions.
  sidebar(model, { module = null } = {}) {
    return `<aside class="sidebar" id="sidebar"><div class="brand"><span class="brand-mark">J</span><div class="brand-copy"><strong>Jarc</strong><small>Operations Database</small></div><button class="sidebar-collapse-top" data-action="collapse-nav" aria-label="Collapse sidebar">${icon("chevron")}</button></div><nav aria-label="Primary navigation">
      <button class="nav-item ${model.screen === "home" ? "active" : ""}" data-action="nav" data-screen="home" data-tooltip="Home" aria-label="Home">${icon("home")}<span class="nav-text">Home</span></button>
      <button class="nav-item ${model.screen === "mywork" ? "active" : ""}" data-action="nav" data-screen="mywork" data-tooltip="My work" aria-label="My work">${icon("work")}<span class="nav-text">My work</span><span class="nav-count">${model.myWork.length}</span></button>
      <button class="nav-item ${model.screen === "integrations" ? "active" : ""}" data-action="nav" data-screen="integrations" data-tooltip="Integrations" aria-label="Integrations">${icon("link")}<span class="nav-text">Integrations</span></button>
      <button class="nav-item" data-action="command-palette" data-place="nav" data-tooltip="Search" aria-label="Search">${icon("search")}<span class="nav-text">Search</span><span class="nav-shortcut">${this.shortcutLabel()}</span></button>
      ${module ? "" : this.workspaceNav(model)}
    </nav><div class="sidebar-footer">${this.moduleNav(model)}<button class="sidebar-settings" data-action="settings" aria-label="Settings">${icon("settings")}<span>Settings</span></button><button class="sidebar-settings" data-action="shortcuts" aria-label="Keyboard shortcuts" aria-keyshortcuts="?">${icon("command")}<span>Keyboard shortcuts</span></button></div></aside>`;
  }
  // The Workspaces heading, the workspace switch, Favorites and the board tree. Not drawn while an app module is open: the
  // module has the screen to itself, and primary navigation stays in the drawer.
  workspaceNav(model) {
    return `<div class="workspace-heading"><p class="nav-label">Workspaces</p><button class="mini-button" data-action="create-workspace" aria-label="Create workspace">${icon("plus")}</button></div>
      ${model.workspace?`<button class="workspace-switch" data-action="workspace-menu" data-tooltip="${this.escape(model.workspace.name)}" aria-label="${this.attr(`${model.workspace.name}, ${model.workspace.boards.length} boards`)}"><span class="workspace-icon ${this.isCustomIcon(model.workspace.icon)?"has-custom-icon":""}" style="background:${this.cssColor(model.workspace.color)}">${this.workspaceIcon(model.workspace)}</span><span class="workspace-name"><strong>${this.escape(model.workspace.name)}</strong><small>${model.workspace.boards.length} boards</small></span>${icon("chevron")}</button><button class="workspace-collapse" data-action="toggle-workspace-section" aria-label="Collapse workspace boards">${icon("chevron")}</button>
      ${model.favoriteBoards.length?`<div class="favorite-nav"><p class="nav-label">Favorites</p>${model.favoriteBoards.map(b=>`<button class="tree-item" data-action="open-record-board" data-board="${this.attr(b.id)}" data-workspace="${this.attr(b.workspaceId)}" aria-label="${this.attr(b.name)}" data-tooltip="${this.attr(b.name)}">${icon("star")}<span class="nav-text">${this.escape(b.name)}</span></button>`).join("")}</div>`:""}<div class="nav-tree">${model.workspace.boards.filter(b=>!b.archived).map((board) => `<div data-board-context="${this.attr(board.id)}" class="board-nav ${model.screen === "board" && model.currentBoardId === board.id ? "selected" : ""}"><button class="tree-item" data-action="open-board" data-id="${this.attr(board.id)}" data-tooltip="${this.escape(board.name)}" aria-label="${this.attr(board.name)}"><span class="nav-text">${this.escape(board.name)}</span>${model.settings.showBoardCounts?`<small class="nav-count">${Number(model.boardRecordCount(board)).toLocaleString()}</small>`:""}</button><button class="board-menu-button" data-action="board-menu" data-id="${this.attr(board.id)}" aria-label="Board options">${icon("more")}</button></div>`).join("")||'<p class="nav-text nav-empty">No boards yet</p>'}</div>`:`<div class="nav-empty-workspaces"><p class="nav-text nav-empty">No workspaces yet</p><button class="new-board-nav" data-action="create-workspace" data-tooltip="Create workspace" aria-label="Create workspace">${icon("plus")} <span class="nav-text">Create workspace</span></button></div>`}
    `;
  }

  // ---- App modules (AppModules.js). The controller is the host (AppController sets view.moduleHost); without one (tests that
  // draw a view on its own) the Fabric panel attached to this view stands in.
  moduleHost(model) { return this.moduleController || { fabric: this.fabricPanel, model }; }
  // The app module open now (its screen, and this person may open it), or null.
  moduleFor(model) { return typeof AppModules === "function" ? AppModules.active(this.moduleHost(model)) : null; }
  // The modules' sidebar buttons, directly above Settings: only those this person may open (Fabric Data: the people the server
  // names as Fabric readers, /features fabricData.read). Fabric keeps its nav-fabric class.
  moduleNav(model) {
    const host = this.moduleHost(model);
    const list = typeof AppModules === "function" ? AppModules.visibleFor(host).filter((m) => m.nav !== false) : (this.fabricPanel?.visible ? [{ id: "fabric", screen: "fabric", label: "Fabric Data", icon: "database" }] : []);
    return list.map((m) => { const on = model.screen === m.screen; return `<button class="sidebar-settings nav-module nav-${this.attr(m.id)} ${on ? "active" : ""}" data-action="nav" data-screen="${this.attr(m.screen)}" data-tooltip="${this.attr(m.label)}" aria-label="${this.attr(m.label)}" ${on ? 'aria-current="page"' : ""}>${icon(m.icon)}<span>${this.escape(m.label)}</span></button>`; }).join("");
  }
  fabricNav(model) { return this.moduleNav(model); } // the earlier name
  // "Back to …" in the header while a module is open: the board that was open before (AppController.moduleReturnLabel), else JARC.
  moduleExit(module) {
    const label = this.moduleExitLabel?.() || "Back to JARC";
    return `<button type="button" class="module-exit" data-action="module-exit" data-module="${this.attr(module.id)}" data-tooltip="${this.attr(label)}">${icon("left")}<span class="module-exit-label">${this.escape(label)}</span></button><span class="context-divider" aria-hidden="true">/</span><strong class="module-title">${this.escape(module.label)}</strong>`;
  }

  topbar(model, { module = null } = {}) {
    const avatar=this.safeImage(model.profile.avatar)?`<img src="${this.attr(this.safeImage(model.profile.avatar))}" alt="">`:this.escape(model.profile.initials);
    const onBoard=this.boardOnScreen(model,module);
    const context = module ? this.moduleExit(module) : `<span>${this.escape(model.workspace?.name||"JARC Database")}</span><span class="context-divider">/</span>${onBoard?this.boardNameButton(model):`<strong>${!model.workspace?"Get started":model.screen==="home"?"Home":model.screen==="mywork"?"My work":model.screen==="system-health"?"System Health":model.screen==="employees"?"People directory":model.screen==="integrations"?"Integrations":this.escape(model.board?.name||"Boards")}</strong>`}`;
    return `<header class="topbar"><div class="top-context"><button class="icon-button mobile-only nav-toggle" data-action="toggle-nav" aria-label="Open navigation" aria-controls="sidebar" aria-expanded="false"><span class="nav-toggle-open">${icon("menu")}</span><span class="nav-toggle-close">${icon("close")}</span></button>${context}</div><button class="global-search-button" data-action="command-palette" data-place="topbar">${icon("search")}<span>Search JARC</span><kbd>${this.shortcutLabel()}</kbd></button><div class="top-actions">${onBoard?this.boardActions(model):""}<button class="save-state" data-action="retry-save" title="Data is saved in this browser" aria-live="polite"><i></i> Saved locally</button><button class="notification-button icon-button" data-action="notifications" aria-label="Notifications">${icon("bell")}${model.unreadCount?`<b>${model.unreadCount}</b>`:""}</button><button class="profile profile-button" data-action="profile-menu" style="background:${this.cssColor(model.profile.color,"#0f9489")}" aria-label="Open profile">${avatar}</button></div></header>`;
  }
  // The open board's actions sit in the top bar, just left of the save status: one set, only while a board is on screen (not
  // on Home, My work or other screens). The board's name is the page's h1 (visually hidden, boardScreen) and the top bar's
  // location. Narrower widths move Import and Export into the board's ⋯ menu (.overflow-narrow items, showBoardMenu), phones
  // also the star and the link (Pin and Copy board link are already in that menu): ui-foundation.css, "Board actions".
  boardOnScreen(model,module=null){return !module&&model.screen==="board"&&Boolean(model.workspace&&model.board)&&!model.boardLinkProblem;}
  // On a board the location's name is a button (the sidebar's pattern for names that may be cut short): its full text is its
  // accessible name, the app's tooltip shows it when cut short, and it opens About this board (full name and description).
  boardNameButton(model){return `<button type="button" class="top-board-name" data-action="board-about" data-tooltip="${this.attr(model.board.name)}" aria-haspopup="dialog"><strong>${this.escape(model.board.name)}</strong></button>`;}
  // About this board: read-only details for anyone who can open the board (also synced boards and people who can't edit):
  // the full name, its workspace and the description. Editing stays where it was (⋯ → Edit description).
  showBoardAbout(model){
    const b=model.board;
    this.overlay(`<div class="modal confirm-modal board-about" role="dialog" aria-modal="true" aria-labelledby="board-about-title"><div class="modal-head"><div><div class="eyebrow">About this board</div><h2 id="board-about-title"><span class="board-about-icon" aria-hidden="true">${this.boardIcon(b)}</span> ${this.escape(b.name)}</h2></div>${this.closeButton()}</div><dl class="board-about-details"><dt>Workspace</dt><dd>${this.escape(model.workspace?.name||"")}</dd><dt>Description</dt><dd class="board-about-description${b.description?"":" is-empty"}">${b.description?this.escape(b.description).replaceAll("\n","<br>"):"No description yet."}</dd>${b.source?.readOnly?`<dt>Source</dt><dd>Synced from monday.com (read-only in JARC)</dd>`:""}</dl><div class="modal-actions"><button type="button" class="button primary" data-action="close-overlay">Done</button></div></div>`);
  }
  boardActions(model){
    return `<div class="board-actions" role="group" aria-label="Board actions"><button class="icon-button ${model.board.favorite ? "active" : ""}" data-action="toggle-favorite" aria-label="Favorite board">${icon("star")}</button>${this.boardLinks?`<button class="icon-button" data-action="copy-board-link" data-id="${this.attr(model.board.id)}" aria-label="Copy board link">${icon("link")}</button>`:""}<button class="button secondary header-action" data-action="import" title="Import records from a CSV file or a JARC backup">${icon("import")} Import</button><button class="button secondary header-action" data-action="export" title="Export this board's records as CSV" ${model.rows.length ? "" : "disabled"}>${icon("export")} Export</button><button class="icon-button" data-action="board-menu" data-current="1" data-id="${this.attr(model.board.id)}" aria-label="More board actions" aria-haspopup="menu">${icon("more")}</button></div>`;
  }

  content(model) {
    if (model.boardLinkProblem) return this.boardLinkProblem(model.boardLinkProblem);
    if (model.screen === "integrations" && this.integrations) return this.integrations.html();
    if (model.screen === "system-health" && this.healthPanel) return this.healthPanel.html();
    // People directory (JARC administration, EmployeesPanel.js): an app module for the people who may open it (below); without
    // employees.view it draws only its no-access state, in the normal JARC layout.
    if (model.screen === "employees" && this.employeesPanel && !this.moduleFor(model)) return this.employeesPanel.html();
    // App modules (Fabric Data) work without any workspace; for anyone else a saved module screen shows Home. The module body
    // fills the rest of the viewport; data-module-scroll marks it for AppController's scroll keeping.
    const mod = typeof AppModules === "function" ? AppModules.forScreen(model.screen) : (model.screen === "fabric" ? { id: "fabric", render: (v) => v.fabricPanel.html() } : null);
    if (mod) { if (this.moduleFor(model) || (typeof AppModules !== "function" && this.fabricPanel?.visible)) return `<div class="module-body" data-module-body="${this.attr(mod.id)}">${mod.render(this, model)}</div>`; if (model.workspace) return this.home(model); }
    if (!model.workspace) return this.noWorkspaces(model);
    if (model.screen === "home") return this.home(model);
    if (model.screen === "mywork") return this.myWork(model);
    return model.board?this.boardScreen(model):this.home(model);
  }

  home(model) {
    const boards=model.workspace.boards.filter(b=>Boolean(b.archived)===Boolean(model.settings.homeArchived));
    const rows=model.allRecords.filter(r=>r.workspaceId===model.workspace.id&&!r.archived&&!r.boardArchived);
    const mine=model.myWork.filter(r=>r.workspaceId===model.workspace.id), due=rows.filter(r=>model.isDueSoon(r));
    const sort=model.settings.homeSort||"updated";
    boards.sort((a,b)=>sort==="name"?a.name.localeCompare(b.name):sort==="used"?(b.openCount||0)-(a.openCount||0):String(b[sort==="created"?"createdAt":"updatedAt"]||b.activity?.[0]?.at||"").localeCompare(String(a[sort==="created"?"createdAt":"updatedAt"]||a.activity?.[0]?.at||"")));
    const recent=model.recentBoardItems.slice(0,3);
    const recordLink=r=>`<button class="focus-record" data-action="open-record-editor" data-id="${this.attr(r.id)}" data-board="${this.attr(r.boardId)}" data-workspace="${this.attr(r.workspaceId)}"><span class="record-avatar">${icon("records")}</span><span><strong>${this.escape(r.serial)}</strong><small>${this.escape(r.boardName)}</small></span><span class="meta">${r.dueDate?this.date(r.dueDate):this.escape(r.status||"")}</span>${icon("chevron")}</button>`;
    return `<div class="home-content"><section class="page-head"><div><div class="eyebrow">${this.escape(model.workspace.name)}</div><h1>Welcome back, ${this.escape(model.profile.name.split(" ")[0])}</h1><p>Pick up where you left off, or make room for what's next.</p></div><button class="button primary" data-action="new-board">${icon("plus")} New board</button></section>
    <div class="home-command-row"><button class="home-command" data-action="command-palette" data-place="home">${icon("search")}<span>Search or jump to…</span><kbd>${this.shortcutLabel()}</kbd></button><button class="button secondary" data-action="home-create-record" ${model.workspace.boards.some(b=>!b.archived)?"":"disabled"}>${icon("plus")} New record</button><button class="button secondary" data-action="home-import" ${model.workspace.boards.some(b=>!b.archived)||this.canImportFile(model)?"":"disabled"}>${icon("import")} Import data</button></div>
    <section class="workspace-summary">${[["Boards",model.workspace.boards.filter(b=>!b.archived).length,"board"],["Records",model.workspace.boards.filter(b=>!b.archived).reduce((n,b)=>n+model.boardRecordCount(b),0).toLocaleString(),"records"],["Assigned to me",mine.length,"people"],["Due in 7 days",due.length,"calendar"]].map(([label,n,ic])=>`<div><span>${icon(ic)} ${label}</span><strong>${n}</strong></div>`).join("")}</section>
    ${!model.settings.dismissedHint?`<div class="onboarding-hint">${icon("command")}<span>Your next action is a keystroke away. <strong>Ctrl K</strong> finds boards, records and commands.</span><button class="icon-button" data-action="dismiss-hint" aria-label="Dismiss keyboard tip">${icon("close")}</button></div>`:""}
    ${recent.length?`<section class="continue-section"><div class="section-heading"><h2>Continue working</h2><span>Recently opened</span></div><div class="continue-grid">${recent.map(b=>`<article class="continue-card"><button class="continue-open" data-action="open-record-board" data-board="${this.attr(b.id)}" data-workspace="${this.attr(b.workspaceId)}"><span class="board-tile-icon">${this.boardIcon(b)}</span><small>${this.escape(b.workspaceName)}</small><strong>${this.escape(b.name)}</strong><span>${model.boardRecordCount(b)} records <span class="dot-separator">·</span> ${b.updatedAt?"Updated "+this.relative(b.updatedAt):"Opened "+this.relative(b.openedAt)}</span></button><button class="card-menu icon-button" data-action="board-menu" data-id="${this.attr(b.id)}" data-workspace="${this.attr(b.workspaceId)}" aria-label="Actions for ${this.escape(b.name)}">${icon("more")}</button></article>`).join("")}</div></section>`:""}
    <section class="focus-grid"><div class="focus-panel"><div class="section-heading"><h2>Assigned to me <small>${mine.length}</small></h2><button data-action="nav" data-screen="mywork">View all</button></div>${mine.slice(0,3).map(recordLink).join("")||`<div class="quiet-empty">${icon("work")}<span><strong>You're clear for now</strong><small>Records assigned to you will appear here.</small></span></div>`}</div><div class="focus-panel"><div class="section-heading"><h2>Due soon <small>${due.length}</small></h2></div>${due.slice(0,3).map(recordLink).join("")||`<div class="quiet-empty">${icon("calendar")}<span><strong>No upcoming deadlines</strong><small>Due dates in the next 7 days appear here.</small></span></div>`}</div></section>
    <section class="boards-section"><div class="section-heading"><h2>Your boards <small>${boards.length}</small></h2><div class="section-controls"><button data-action="toggle-home-archived" class="${model.settings.homeArchived?"active":""}">${model.settings.homeArchived?"Show active":"Archived"}</button><label class="sr-only" for="home-sort">Sort boards</label><select id="home-sort" data-action="home-sort">${[["updated","Recently updated"],["name","Name"],["created","Created"],["used","Most used"]].map(([v,t])=>`<option value="${v}" ${sort===v?"selected":""}>${t}</option>`).join("")}</select></div></div><div class="board-list">${boards.map(b=>`<article class="board-list-row" data-board-context="${this.attr(b.id)}" data-workspace="${this.attr(model.workspace.id)}"><button class="board-list-open" data-action="open-board" data-id="${this.attr(b.id)}"><span class="board-tile-icon">${this.boardIcon(b)}</span><span><strong>${this.escape(b.name)}</strong><small>${this.escape(b.description||model.workspace.name)}</small></span><span class="board-stat">${model.boardRecordCount(b)} records</span><span class="board-stat">${b.activity.length} updates</span><span class="board-age">${b.updatedAt?this.relative(b.updatedAt):"No recent activity"}</span></button><button class="icon-button favorite-control ${b.favorite?"active":""}" data-action="favorite-board" data-id="${this.attr(b.id)}" aria-label="${b.favorite?"Unpin":"Pin"} ${this.escape(b.name)}">${icon("star")}</button><button class="icon-button" data-action="board-menu" data-id="${this.attr(b.id)}" aria-label="Actions for ${this.escape(b.name)}">${icon("more")}</button></article>`).join("")||`<div class="empty-state"><span class="empty-symbol">${icon("board")}</span><h2>${model.settings.homeArchived?"No archived boards":"No boards yet"}</h2><p>Create a board to start organizing your work.</p><button class="button primary" data-action="new-board">${icon("plus")} Create board</button></div>`}</div></section></div>`;
  }


  // No workspaces yet (a new shared database): an invitation to create the first one, inside the normal layout.
  noWorkspaces(model) {
    const shared=model.storage?.adapter?.mode==="resource";
    const steps=[["layout","Create a workspace","One per team, site or project."],["board","Add boards","Tables for jobs, assets, orders or anything you track."],["records","Fill in records","Edit cells in place, import CSV files and assign owners."]];
    return `<section class="no-workspace" aria-labelledby="no-workspace-title"><div class="no-workspace-card"><span class="empty-symbol">${icon("layout")}</span><div class="eyebrow">Welcome${model.profile?.name?", "+this.escape(String(model.profile.name).split(" ")[0]):""}</div><h1 id="no-workspace-title">Create your first workspace</h1><p>${shared?"There are no workspaces in JARC Database yet. Workspaces you create are saved to the shared database.":"There are no workspaces yet. Create one to start organizing boards and records."}</p><button class="button primary no-workspace-create" data-action="create-workspace">${icon("plus")} Create workspace</button><ol class="no-workspace-steps">${steps.map(([ic,title,text])=>`<li><span class="no-workspace-step-icon">${icon(ic)}</span><span><strong>${title}</strong><small>${text}</small></span></li>`).join("")}</ol></div></section>`;
  }

  myWork(model) {
    const rows = model.myWork;
    return `<section class="page-head"><div><div class="eyebrow">Assigned to ${this.escape(model.profile.initials)}</div><h1>My work</h1><p>Items assigned to you across every workspace and board.</p></div></section><section class="data-region"><div class="group-title"><span class="status-dot landing"></span>Assigned items <small>${rows.length}</small></div>${rows.length ? this.crossBoardTable(rows) : this.blank("work", "Nothing assigned yet", `Choose ${this.escape(model.profile.initials)} as the owner of a record and it will appear here.`)}</section>`;
  }

  // A direct board link that didn't open. "missing" doesn't say whether the board exists: a board this person can't see looks
  // exactly like a deleted one, so a link never reveals anything about boards they have no access to.
  // While a board shows the copy saved in this browser (BoardCache) and the server's is fetched: a quiet line, never a toast.
  // The board can be used meanwhile. If the check fails: say so, with Retry.
  boardFreshness(model) {
    const load = model.boardLoadState(), failed = model.refreshFailed?.has(String(model.serverId?.(model.board.id) ?? model.board.id));
    if (load.state !== "cached") return "";
    const when = load.cachedAt ? ` from ${this.relative(new Date(load.cachedAt).toISOString())}` : "";
    return failed
      ? `<p class="board-freshness is-failed" role="status">${icon("refresh")}<span>Showing the copy saved in this browser${when}. Couldn't check for changes.</span><button type="button" class="link-button" data-action="retry-board-refresh">Retry</button></p>`
      : `<p class="board-freshness" role="status"><span class="board-freshness-dot" aria-hidden="true"></span><span>Showing the copy saved in this browser${when} · checking for changes…</span></p>`;
  }
  boardLinkProblem(kind) {
    const [title, text] = kind === "invalid"
      ? ["This board link isn't valid.", "Part of the link may be missing. Ask the person who sent it to copy it again with Copy board link."]
      : ["This board could not be found.", "It may have been deleted, or it isn't shared with you. If you think you should have access, ask the person who sent the link."];
    return `<section class="empty-state board-link-problem" role="alert" aria-labelledby="board-link-problem-title"><span class="empty-symbol">${icon("board")}</span><h2 id="board-link-problem-title">${title}</h2><p>${text}</p><button class="button primary" data-action="nav" data-screen="home">${icon("home")} Go to Home</button></section>`;
  }

  boardScreen(model) {
    return `<section class="board-head"><h1 class="sr-only">${this.escape(model.board.name)}</h1><div class="board-breadcrumb mobile-only"><button data-action="nav" data-screen="home">${this.escape(model.workspace.name)}</button> / ${this.escape(model.board.name)}</div>${this.tabs(model)}</section><div class="board-surface" data-board-freshness="${model.boardLoadState().state==="cached"?"cached":"current"}">${this.boardFreshness(model)}${model.board.source?.readOnly ? `<div class="readonly-banner" role="note">${icon("lock")}<span><strong>Synced from monday.com.</strong> This board is read-only in JARC: changes arrive from monday.com.</span></div>` : ""}${this.toolbar(model)}${this.filterChips(model)}${model.selected.size ? this.bulkBar(model) : ""}<div class="board-view-region">${this.boardView(model)}</div></div>`;
  }

  // Views bar: Main Table, then the board's views as compact tabs, then "+ Views". Archived records open from the
  // board's More menu (or + Views) and show here as a closable tab.
  tabs(model) {
    const views=model.board.savedViews||[], active=model.activeView, icons=Object.fromEntries(VIEW_TYPES.map(([t,,i])=>[t,i])), main=!active&&!model.showArchived;
    return `<div class="view-tabs" role="tablist" aria-label="Board views"><span class="view-tab ${main?"active":""}"><button role="tab" aria-selected="${main}" data-action="main-table">${icon("layout")} Main Table</button></span>${views.map((v)=>{const on=!model.showArchived&&active&&String(active.id)===String(v.id);return `<span class="view-tab ${on?"active":""}"><button role="tab" aria-selected="${Boolean(on)}" data-action="open-view" data-id="${this.attr(v.id)}">${icon(icons[v.view]||"layout")} ${this.escape(v.name)}${v.personal?' <small class="view-personal-badge">Only you</small>':""}</button>${on?`<button class="view-tab-menu" data-action="view-menu" data-id="${this.attr(v.id)}" aria-label="Options for the ${this.attr(v.name)} view" aria-haspopup="menu">${icon("chevron")}</button>`:""}</span>`;}).join("")}${model.showArchived?`<span class="view-tab active archived-tab"><button role="tab" aria-selected="true">${icon("archive")} Archived records <small>${model.archivedCount}</small></button><button class="view-tab-menu" data-action="main-table" aria-label="Close archived records">${icon("close")}</button></span>`:""}<button class="add-view-button" data-action="views-menu" aria-haspopup="menu">${icon("plus")} Views</button>${model.viewChanged?`${model.canManageView(model.activeView)?`<button class="view-save-button" data-action="save-active-view">Save to this view</button>`:""}<button class="button secondary small view-revert-button" data-action="revert-view" aria-label="Revert to what this view has saved">Revert</button>`:""}</div>`;
  }

  // Board toolbar (T1): New record ▾ · Search · Person · Filter | ▾ · Sort · Hide · Group by · ⋯ (Forms is in ⋯). Choices
  // use themed menus (BoardGroups.js), not native selects, so they match light and dark mode. Badges count conditions, sort
  // levels and hidden columns, never records.
  toolbar(model) {
    const editable=!model.board.source?.readOnly, hidden=model.board.columns.filter((c)=>!model.columnShown(c)).length;
    const newButton=editable?`<div class="split-button"><button class="button primary compact-primary" data-action="open-form">${icon("plus")} New record</button><button class="button primary split-toggle" data-action="toolbar-menu" data-menu="new" aria-haspopup="menu" aria-expanded="false" aria-label="More ways to create">${icon("chevron")}</button></div>`:"";
    // Person: its own button (several people, "Me" first); the avatars of whoever is chosen.
    const people=model.ownerColumn?(model.quickPeople||[]):[], face=(p)=>`<span class="person-avatar">${this.escape(p==="@me"?"Me":this.initials(model.personLabel(p)))}</span>`;
    const person=model.ownerColumn?`<button type="button" class="tool-button menu-button person-filter-button ${people.length?"active":""}" data-action="toolbar-menu" data-menu="people" data-no-hint aria-haspopup="menu" aria-expanded="false" aria-label="Person${people.length?`, ${people.length} chosen`:""}">${people.length?`<span class="person-stack" aria-hidden="true">${people.slice(0,2).map(face).join("")}${people.length>2?`<small>+${people.length-2}</small>`:""}</span>`:icon("user")}<span>Person</span></button>`:"";
    // Filter | ▾: the main part opens the quick filters, the arrow the advanced conditions; both edit the same filter.
    const active=model.filterConditionCount||0;
    const filter=`<div class="tool-split filter-split${active?" active":""}" role="group" aria-label="Filter"><button type="button" class="tool-button menu-button ${active?"active":""}" data-action="toolbar-menu" data-menu="filter" data-status="${this.attr(model.quickStatus)}" data-quick="${this.attr(model.quickShow)}" data-person="${this.attr((model.quickPeople||[]).join(","))}" aria-haspopup="menu" aria-expanded="false"${active?` aria-label="Filter, ${active} condition${active===1?"":"s"} on"`:""}>${icon("filter")}<span>Filter</span>${active?`<small class="tool-count" aria-hidden="true">${active}</small>`:""}</button><button type="button" class="tool-button filter-advanced-toggle ${active?"active":""}" data-action="view-filter" aria-haspopup="dialog" aria-expanded="false" aria-label="Advanced filters">${icon("chevron")}</button></div>`;
    // Sort shows when a sort is on: the number of sort levels (a view's sort, or the one chosen here), never a record count.
    const sorts=(model.liveOrderBy||[]).filter((s)=>s.key!=="position").length||(model.sortKey&&!model.manualSort?1:0);
    // T3 responsive labels: each label is a .tool-label span that CSS hides on narrow screens (Group by first, then Hide, then
    // Sort); the button keeps its icon, badge and an aria-label, so its name never depends on the label. No hover bubble on
    // these labelled actions (a title only repeated the label; with the app's own tooltip it drew two bubbles). Icon-only
    // buttons (▾, ⋯) keep a title as their one visible hint. Person, Sort, Hide and Group by are ordinary actions marked
    // data-no-hint: no hover text even when their label collapses (owner's decision); the icon stays, with any count beside it.
    const sort=`<button type="button" class="tool-button sort-button ${sorts?"active":""}" data-action="sort" data-no-hint aria-haspopup="dialog" aria-expanded="false" aria-label="${sorts?`Sort, ${sorts} active`:"Sort"}">${icon("sort")}<span class="tool-label">Sort</span>${sorts?`<small class="tool-count" aria-hidden="true">${sorts}</small>`:""}</button>`;
    const groupLabel=model.groupByColumn?`Group: ${model.groupByColumn.label}`:"Group by";
    const groupBy=`<button type="button" class="tool-button menu-button groupby-button ${model.groupByColumn?"active":""}" data-action="toolbar-menu" data-menu="groupby" data-no-hint aria-haspopup="menu" aria-expanded="false" aria-label="${this.attr(groupLabel)}">${icon("group")}<span class="tool-label">${this.escape(groupLabel)}</span>${icon("chevron")}</button>`;
    // Hide: an ordinary action, so no hover text even when its label is collapsed (owner's decision); its icon stays beside the
    // count, and the accessible name says how many columns are hidden.
    const hide=`<button type="button" class="tool-button hide-button ${hidden?"active":""}" data-action="column-picker" data-no-hint aria-haspopup="dialog" aria-label="${hidden?`Hide columns, ${hidden} hidden`:"Hide columns"}">${icon("hide")}<span class="tool-label">Hide</span>${hidden?`<small class="tool-count" aria-hidden="true">${hidden}</small><span class="sr-only"> hidden</span>`:""}</button>`;
    return `<section class="board-tools"><div class="tool-left">${newButton}<label class="search-field">${icon("search")}<input id="board-search" data-action="search" value="${this.escape(model.query)}" placeholder="Search this board" aria-label="Search records in this board"><kbd>/</kbd></label>${person}${filter}${sort}${hide}${groupBy}</div><div class="tool-right"><button class="icon-button" data-action="view-overflow" aria-label="More view options">${icon("more")}</button></div></section>`;
  }


  // Floating bulk-action bar: count, then the actions that fit this board. Archive (restorable) and Delete (permanent)
  // are separate; Delete is last and red.
  bulkBar(model) {
    const n=model.selected.size, btn=(action,ic,label,extra="")=>`<button type="button" class="bulk-action ${extra}" data-action="${action}">${icon(ic)}<span>${label}</span></button>`;
    return `<div class="bulk-bar" role="toolbar" aria-label="${n} record${n===1?"":"s"} selected"><span class="bulk-count">${n}</span><strong class="bulk-label">${n===1?"Record":"Records"} selected</strong><div class="bulk-actions">${model.statusColumn?btn("bulk-status","tag","Status"):""}${model.priorityColumn?btn("bulk-priority","flag","Priority"):""}${model.ownerColumn?btn("bulk-owner","user","Assign"):""}${btn("bulk-duplicate","copy","Duplicate")}${btn("bulk-export","export","Export")}${model.showArchived?btn("bulk-restore","archive","Restore"):btn("bulk-archive","archive","Archive")}${model.board.groups.length&&!model.board.source?.readOnly?btn("group-pick","group","Group"):""}${btn("bulk-move","right","Move to")}${btn("delete-selected","trash","Delete","danger")}</div><button type="button" class="icon-button bulk-close" data-action="clear-selection" aria-label="Clear selection" aria-keyshortcuts="Escape">${icon("close")}</button></div>`;
  }
  // Resource mode loads a board's records when it opens: loading, failed and partly loaded (large board) states.
  boardView(model) {
    const load=model.boardLoadState();
    if(load.state==="loading"||load.state==="none")return this.boardSkeleton(model);
    // A failed load never changed anything: the message says so (the storage error text is written for saves).
    if(load.state==="error")return `<section class="empty-state" role="alert"><span class="empty-symbol">${icon("records")}</span><h2>Records couldn't load</h2><p>${this.escape(this.loadErrorText(model.boardLoadErrorCode))}</p><button class="button secondary" data-action="retry-board-load">Try again</button></section>`;
    const partial=load.state==="partial"?`<div class="notice partial-notice" role="status"><span>Showing the first ${Number(load.loaded||0).toLocaleString()} of ${Number(load.total||0).toLocaleString()} records. Search, filters and sorting apply to the loaded records.</span> <button class="button secondary" data-action="load-more-records">Load more</button></div>`:"";
    const access=model.viewAccess?.();if(access)return this.viewRefusal(model,access);
    return (model.liveViewFilter?this.viewFilterNote(model):"")+(model.serverView?this.serverViewNotice(model):model.storage?.canFilterOnServer?"":partial)+(model.revealHidden?this.revealNotice():"")+this.boardRecordsView(model);
  }
  // A record located from search that this view's filters hide is shown anyway (BoardModel.reveal): said so, with the way back.
  revealNotice(){
    return `<div class="notice reveal-notice" role="status"><span>${icon("search")} Showing a record from search that this view's filters hide.</span> <button type="button" class="button secondary small" data-action="reveal-clear">Back to view</button></div>`;
  }
  // S0-B (X2): the view's conditions name a Connect / Mirror column this person can't open. Nothing is shown under the view's
  // name (no records, no count) and nothing about the linked board beyond the column's label, which the board already shows.
  viewRefusal(model,access){
    if(access.state==="checking")return `<div class="records-indicator" role="status">Checking access to this view…</div>`;
    const label=this.escape(access.label),view=access.scope==="view"?model.activeView:null;
    const why=access.reason==="mirror"?"a Mirror column, which can't be filtered":"which links to a board you can't open";
    const text=access.scope==="view"?`${view?"This view":"These conditions"} filter${view?"s":""} on “${label}”, ${why}, so ${view?"it":"they"} can't be shown to you.`:access.reason==="mirror"?`You can't filter by “${label}”: it's a Mirror column.`:`You can't filter by “${label}”: it links to a board you can't open.`;
    const actions=access.scope==="view"?`<button class="button primary" data-action="main-table">Go to Main Table</button><button class="button secondary" data-action="views-menu" aria-haspopup="menu">Choose another view</button>`:`<button class="button primary" data-action="clear-filters">Clear filters</button>`;
    return `<section class="empty-state view-refused" role="alert" data-refused-column="${this.attr(access.key)}"><span class="empty-symbol">${icon("lock")}</span><h2>${view?`“${this.escape(view.name)}” can't be shown`:"This filter can't be used"}</h2><p>${text}</p><div class="view-refused-actions">${actions}</div></section>`;
  }
  // The conditions of the open view, in words.
  static FILTER_WORDS={in:"is",notIn:"is not",contains:"contains",notContains:"doesn't contain",empty:"is empty",notEmpty:"has a value",anyToken:"includes",noToken:"doesn't include",
    equalsText:"is exactly",notEqualsText:"isn't exactly",startsWith:"starts with",endsWith:"ends with",
    eq:"=",ne:"≠",gt:">",lt:"<",gte:"≥",lte:"≤",between:"is between",
    before:"is before",after:"is after",onOrAfter:"is on or after",dateRange:"is from",datePreset:"is within",checked:"is checked",unchecked:"isn't checked"};
  static FILTER_PRESETS={today:"today",yesterday:"yesterday",tomorrow:"tomorrow",thisWeek:"this week",lastWeek:"last week",nextWeek:"next week",thisMonth:"this month",lastMonth:"last month",nextMonth:"next month",pastDays:"the past … days",nextDays:"the next … days"};
  // Which comparisons the editor offers for a column type (the server checks the same: domain/record-filter.js).
  static filterCmpsFor(type){
    switch(type){
      case "number":return ["eq","ne","gt","gte","lt","lte","between","empty","notEmpty"];
      case "date":return ["datePreset","in","before","after","onOrAfter","dateRange","empty","notEmpty"];
      case "checkbox":return ["checked","unchecked"];
      case "status":case "priority":case "dropdown":case "owner":return ["in","notIn","anyToken","noToken","empty","notEmpty"];
      case "group":return ["in","notIn"];
      case "files":case "connect":return ["empty","notEmpty"];
      default:return ["contains","notContains","in","notIn","equalsText","notEqualsText","startsWith","endsWith","anyToken","noToken","empty","notEmpty"];
    }
  }
  static FILTER_NO_VALUE=new Set(["empty","notEmpty","checked","unchecked"]);
  // PE-3: one check for "a change that couldn't be saved waits for Retry in this page" (the Lock / Sign out warning and the sign-in note).
  static failedEditPending(model){ return Boolean(model?.failure || model?.saveState === "error"); }
  // A typed value quoted in a mark, status or message: one line, at most `max` characters.
  static clip(value,max=200){ const text=String(value??"").replace(/\s+/g," ").trim(); return text.length>max?`${text.slice(0,max-1)}…`:text; }
  // Which suggestions a list condition offers (FilterValuePicker.sourceFor; the same rules when that file isn't loaded).
  static filterValueSource(column,cmp){
    if(typeof FilterValuePicker==="function")return FilterValuePicker.sourceFor(column,cmp);
    if(!["in","notIn","anyToken","noToken"].includes(cmp))return null;
    const t=column?.type;return ["status","priority","dropdown"].includes(t)?"options":t==="group"?"group":t==="owner"?"people":t==="date"?"date":!t||["checkbox","files","connect","mirror"].includes(t)?"typed":"values";
  }
  // The Value control of a list condition: chosen values kept exactly in a hidden input; chips and list drawn on mount.
  static filterValuePicker(r,c,view){
    const v=(r.values||[]).filter((x)=>typeof x==="string"),source=AppView.filterValueSource(c,r.cmp)||"typed",label=view.escape(c?.label||r.key||"column");
    return `<div class="fvp" data-fvp="${source}" data-key="${view.attr(r.key)}" data-cmp="${view.attr(r.cmp)}"><input type="hidden" name="values-json" value="${view.attr(JSON.stringify(v))}"><div class="fvp-box"><span class="fvp-chips" role="list" aria-label="Chosen values for ${label}"></span><input class="fvp-search" type="text" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-haspopup="listbox" autocomplete="off" spellcheck="false" maxlength="500" value="${view.attr(typeof r.pending==="string"?r.pending:"")}" aria-label="Values for ${label}: search or choose"></div><div class="fvp-list" role="listbox" aria-multiselectable="true" aria-label="Values for ${label}" hidden></div><span class="fvp-status" role="status" aria-live="polite"></span></div>`;
  }
  static mountFilterPickers(form,model){if(typeof FilterValuePicker==="function"&&form&&typeof form.querySelectorAll==="function")FilterValuePicker.mountAll(form,model);}
  filterRuleText(model,r){
    const c=model.board.columns.find((x)=>x.key===r.key),v=r.values||[],label=this.escape(c?.label||r.key),word=AppView.FILTER_WORDS[r.cmp]||r.cmp;
    if(r.cmp==="datePreset"){const[p,n]=v;return `${label} is within ${this.escape(p==="pastDays"?`the past ${n} days`:p==="nextDays"?`the next ${n} days`:AppView.FILTER_PRESETS[p]||p)}`;}
    if(r.cmp==="between"||r.cmp==="dateRange")return `${label} ${word} ${this.escape(v[0]??"")} to ${this.escape(v[1]??v[0]??"")}`;
    const shown=v.map((x)=>x===""?"(empty)":x==="@me"?"me":c?.type==="owner"?model.personName(x):x);
    return `${label} ${word}${v.length?` ${this.escape(shown.slice(0,3).join(", "))}${v.length>3?` +${v.length-3} more`:""}`:""}`;
  }
  filterNodeText(model,n,top=true){const parts=[...(n.rules||[]).map((r)=>this.filterRuleText(model,r)),...(n.groups||[]).map((g)=>this.filterNodeText(model,g,false))],text=parts.join(n.op==="or"?" or ":" and ");return top||parts.length<2?text:`(${text})`;}
  // The open view's conditions in words, with how many records match (a large board's total comes from the server).
  viewFilterNote(model){const f=model.liveViewFilter,count=model.serverView?"":` · ${model.visibleRows.length.toLocaleString()} matching`;return `<div class="notice view-filter-note" role="status"><span>${icon("filter")} ${this.filterNodeText(model,f)}</span><span class="view-filter-count">${count}</span> <button class="button secondary small" data-action="view-filter">Edit conditions</button></div>`;}
  // A large board's count: the true total, whatever is loaded here. Other layouts load their list a page at a time.
  serverViewNotice(model){const v=model.serverView;if(v.error)return `<div class="notice partial-notice" role="alert"><span>These records didn't arrive, so what's shown may be incomplete.</span> <button class="button secondary" data-action="view-retry">Try again</button></div>`;const text=model.query.trim().length>=2&&!model.boardSearchAvailable;if(v.total===null)return `<div class="records-indicator" role="status">Finding records…</div>`;const flat=v.flat&&!model.serverViewComplete;return `<div class="records-indicator" role="status"><strong>${v.total.toLocaleString()}</strong> record${v.total===1?"":"s"}${text?" · search covers the records loaded so far":""}${flat?` · showing ${v.order.size.toLocaleString()} <button class="button secondary small" data-action="view-load-more">Load more</button>`:""}</div>`;}
  // Edit the open view's conditions: a list joined by all or any, with groups of their own (up to three levels, as the
  // server allows). Each comparison offers the input its column type needs; changing the column or the comparison redraws
  // the row (AppController.readFilterDraft keeps what was typed). Paths: "r" is the top list, "r.0" its first group, ...
  static FILTER_DEPTH=3;
  showViewFilter(model,draft,{error="",anchor=null}={}){
    const cols=model.board.columns.filter((c)=>c.type!=="mirror"), words=AppView.FILTER_WORDS, byKey=new Map(cols.map((c)=>[c.key,c]));
    const sel=(name,label,items,current)=>`<select name="${name}" aria-label="${label}">${items.map(([v,t])=>`<option value="${this.attr(v)}" ${String(v)===String(current)?"selected":""}>${this.escape(t)}</option>`).join("")}</select>`;
    const valueInput=(r,c)=>{
      const v=r.values||[],type=c?.type;
      if(AppView.FILTER_NO_VALUE.has(r.cmp))return "";
      if(r.cmp==="datePreset"){const p=v[0]||"today",counted=p==="pastDays"||p==="nextDays";return `${sel("preset","Period",Object.entries(AppView.FILTER_PRESETS),p)}${counted?`<input name="days" type="number" min="1" max="3650" step="1" value="${this.attr(v[1]||"7")}" aria-label="Number of days">`:""}`;}
      if(r.cmp==="between")return `<input name="from" type="number" step="any" value="${this.attr(v[0]??"")}" aria-label="From"><input name="to" type="number" step="any" value="${this.attr(v[1]??"")}" aria-label="To">`;
      if(r.cmp==="dateRange")return `<input name="from" type="date" value="${this.attr(v[0]??"")}" aria-label="From"><input name="to" type="date" value="${this.attr(v[1]??v[0]??"")}" aria-label="To">`;
      if(["eq","ne","gt","lt","gte","lte"].includes(r.cmp))return `<input name="value" type="number" step="any" value="${this.attr(v[0]??"")}" aria-label="Number">`;
      // A date: one date control, for "is" and a saved "is not" alike (checked as a date on Apply). A saved list of several dates
      // or "(empty)" keeps every value as a chip (FilterValuePicker, "date": typed dates checked) instead of showing only the first.
      const oneDate=!["in","notIn"].includes(r.cmp)||!v.length||(v.length===1&&v[0]!=="");
      // "is" / "is not" with no date: said on the row (Apply leaves it out), as the value lists say it (AppController.onInput keeps
      // it in step while a date is typed or cleared).
      const dateHint=["in","notIn"].includes(r.cmp)?`<p class="fvp-removal date-removal"${v[0]?" hidden":""}>No value chosen: this condition will be removed when you apply.</p>`:"";
      if(type==="date"&&["in","notIn","before","after","onOrAfter"].includes(r.cmp)&&oneDate)return `<input name="value" type="date" value="${this.attr(v[0]??"")}" aria-label="Date">${dateHint}`;
      if(["equalsText","notEqualsText","startsWith","endsWith"].includes(r.cmp))return `<input name="value" type="text" maxlength="500" value="${this.attr(v[0]??"")}" aria-label="Text">`;
      // "contains" / "doesn't contain": typed text on one line (a saved condition with several texts keeps them as chips).
      if(["contains","notContains"].includes(r.cmp)&&v.length<=1)return `<input name="value" type="text" maxlength="500" value="${this.attr(v[0]??"")}" aria-label="Text">`;
      // Everything else: a searchable list of the column's values (FilterValuePicker), chosen values as chips. The values are
      // kept exactly in a hidden input; the chips and the list are drawn with textContent when the form is mounted.
      return AppView.filterValuePicker(r,c,this);
    };
    const rule=(r,i,path,op)=>{
      const c=byKey.get(r.key),cmps=AppView.filterCmpsFor(c?.type);if(!cmps.includes(r.cmp))cmps.unshift(r.cmp); // a saved comparison is never silently changed
      // The connector is the row's OWN group operator, written as text (the first row: "Where"); syncFilterJoins keeps it in step
      // when that group's all / any choice changes. No CSS is needed for its meaning.
      const join=i===0?`<span class="view-filter-join">Where</span>`:`<span class="view-filter-join" data-join="1">${AppView.filterJoinWord(op)}</span>`;
      return `<div class="view-filter-rule" data-path="${path}" data-index="${i}">${join}${sel("key","Column",cols.map((x)=>[x.key,x.label||x.key]),r.key)}${sel("cmp","Comparison",cmps.map((k)=>[k,words[k]||k]),r.cmp)}<span class="view-filter-value">${valueInput(r,c)}</span><button type="button" class="icon-button" data-action="view-filter-remove" data-path="${path}" data-index="${i}" aria-label="Remove this condition">${icon("close")}</button></div>`;
    };
    const node=(n,path,depth)=>{
      const top=depth===0,opSel=`<select name="op" aria-label="${top?"Records must match":"This group matches"}"><option value="and" ${n.op!=="or"?"selected":""}>all of these</option><option value="or" ${n.op==="or"?"selected":""}>any of these</option></select>`;
      const rules=(n.rules||[]).map((r,i)=>rule(r,i,path,n.op)).join(""),groups=(n.groups||[]).map((g,i)=>node(g,`${path}.${i}`,depth+1)).join("");
      return `<div class="view-filter-node${top?"":" view-filter-group"}" data-path="${path}">
        ${top?`<label class="field view-filter-match">Records must match${opSel}</label>`:`<div class="view-filter-group-head"><label>Group: ${opSel}</label><button type="button" class="icon-button" data-action="view-filter-remove-group" data-path="${path}" aria-label="Remove this group">${icon("close")}</button></div>`}
        <div class="view-filter-rules">${rules||(top&&!groups?'<p class="menu-note">No conditions: this view shows every record.</p>':"")}</div>
        <div class="view-filter-groups">${groups}</div>
        <div class="view-filter-actions"><button type="button" class="link-button view-filter-new" data-action="view-filter-add" data-path="${path}"${full.rules?' disabled title="A filter can have at most 25 conditions"':""}>${icon("plus")} New filter</button>${depth<AppView.FILTER_DEPTH?`<button type="button" class="link-button view-filter-new" data-action="view-filter-add-group" data-path="${path}"${full.groups||full.rules?' disabled title="A filter can have at most 10 groups and 25 conditions"':""}>${icon("plus")} New group</button>`:""}</div>
      </div>`;
    };
    // T1: an anchored panel under the Filter ▾ (a bottom sheet on phones), not a centred window. The draft applies with Apply;
    // Cancel, Escape or a click outside leave the filter as it was. The browser checks the server's limits before sending.
    const L=BoardModel.FILTER_LIMITS,stats={rules:BoardModel.filterLeafCount(draft),groups:0},countGroups=(n)=>{for(const g of n.groups||[]){stats.groups+=1;countGroups(g);}};countGroups(draft);
    const full={rules:stats.rules>=L.rules,groups:stats.groups>=L.groups};
    const quickOk=draft.op!=="or"||((draft.rules||[]).length+(draft.groups||[]).length)<=1, canSave=Boolean(model.activeView&&model.canManageView(model.activeView));
    const showing=typeof QuickFilters==="function"&&QuickFilters.showingText?QuickFilters.showingText(model):"";
    const body=`<div class="quick-filter-head view-filter-head"><div class="quick-filter-title"><strong>Advanced filters</strong>${showing?`<small class="quick-filter-count" role="status">${this.escape(showing)}</small>`:""}</div>
      <div class="quick-filter-actions"><button type="button" class="link-button quick-head-action" data-action="view-filter-clear" ${stats.rules?"":'disabled aria-disabled="true"'}>Clear all</button>${canSave?`<button type="button" class="button secondary small" data-action="view-filter-save">Save to this view</button>`:""}${this.closeButton()}</div></div>
      <div class="view-filter-body">${node(draft,"r",0)}
      <p class="view-filter-limits menu-note" aria-live="polite">${stats.rules} of ${L.rules} conditions · ${stats.groups} of ${L.groups} groups</p>
      ${error?`<p class="field-error" role="alert">${this.escape(error)}</p>`:""}
      <p class="menu-note">Periods such as "this week" are counted from today (Philippine time) whenever the view is opened. Weeks start on Monday.</p></div>
      <div class="modal-actions view-filter-footer"><button type="button" class="button secondary" data-action="close-overlay">Cancel</button><button class="button primary" type="submit">Apply</button><span class="modal-spacer"></span><button type="button" class="link-button quick-switch" data-action="view-filter-quick" ${quickOk?"":'disabled title="Conditions joined by “any of these” can only be edited here"'}>Switch to quick filters</button></div>`;
    const open=document.querySelector("#overlay-root .view-filter-form");
    if(open){open.innerHTML=body;this.placeFilterPanel(open,anchor);AppView.watchFilterJoins(open);AppView.mountFilterPickers(open,model);return;}
    // novalidate: Apply's own checks (AppController.checkFilterRows / finishFilterDraft) mark the row and say why, in the panel.
    this.overlay(`<form class="modal view-filter-form view-filter-panel" data-action="view-filter-form" aria-label="Advanced filters" novalidate>${body}</form>`,"filter-overlay");
    this.placeFilterPanel(document.querySelector("#overlay-root .view-filter-form"),anchor);
    AppView.watchFilterJoins(document.querySelector("#overlay-root .view-filter-form"));
    AppView.mountFilterPickers(document.querySelector("#overlay-root .view-filter-form"),model);
  }
  // Advanced filters: the word between a group's rows, from that group's operator ("and" → And, "or" → Or).
  static filterJoinWord(op){return op==="or"?"Or":"And";}
  // Each group's rows (not its sub-groups') take the word of the group's own all / any choice, as it is now in the form.
  static syncFilterJoins(form){
    if(!form)return;
    for(const node of form.querySelectorAll(".view-filter-node")){
      const word=AppView.filterJoinWord(node.querySelector(":scope > .field [name='op'], :scope > .view-filter-group-head [name='op']")?.value);
      for(const el of node.querySelectorAll(":scope > .view-filter-rules > .view-filter-rule > .view-filter-join[data-join]"))el.textContent=word;
    }
  }
  // Once per form (a redraw keeps the form): an all / any change updates the words at once, before anything is applied.
  static watchFilterJoins(form){
    if(!form||form.dataset?.joins)return;
    form.dataset.joins="1";
    form.addEventListener?.("change",(event)=>{if(event.target?.name==="op")AppView.syncFilterJoins(form);});
  }
  // Under its button (Popover.js placement: flips above when there is more room there, stays inside the viewport); a
  // bottom sheet under 640 px. Follows the window's size while open.
  // fallback: the toolbar button it belongs to when no anchor is given (a redraw): Filter ▾, or Sort (T3).
  placeFilterPanel(panel,anchor,fallback="[data-action=view-filter]"){
    if(!panel)return;
    const target=anchor?.isConnected?anchor:document.querySelector(`.board-tools ${fallback}`);
    if(target)this.filterPanelAnchor=target;
    const place=()=>{
      if(!panel.isConnected){window.removeEventListener("resize",this.filterPanelResize);return;}
      const sheet=window.matchMedia?.("(max-width: 640px)").matches;panel.classList.toggle("is-sheet",Boolean(sheet));
      const at=this.filterPanelAnchor?.isConnected?this.filterPanelAnchor:null;
      if(sheet||!at||!window.Popover?.position){panel.style.left=panel.style.top="";if(!sheet&&!at){panel.style.left="50%";panel.style.top="80px";panel.style.transform="translateX(-50%)";}return;}
      panel.style.transform="";window.Popover.position(panel,at,{placement:"bottom-start",sheetBelow:0});
    };
    place();
    window.removeEventListener("resize",this.filterPanelResize);this.filterPanelResize=place;window.addEventListener("resize",place);
  }
  loadErrorText(code){const C=(typeof StorageError!=="undefined"&&StorageError.CODES)||{};if(code===C.FORBIDDEN)return "You don't have access to this board's records any more. Ask a workspace admin if you need it.";if(code===C.NOT_FOUND)return "This board no longer exists. Reload to see the latest boards.";return "This board's records didn't arrive, so nothing was changed. Check your connection and try again.";}
  boardRecordsView(model) {
    const rows=model.displayRows??model.visibleRows, settled=!model.serverView||model.serverView.total===0; if(!rows.length&&settled&&model.filtersActive)return `<section class="empty-state"><span class="empty-symbol">${icon("search")}</span><h2>No records match this view</h2><p>Try a different search or remove the active filters.</p><button class="button secondary" data-action="clear-filters">Clear search and filters</button></section>`; if(!rows.length&&settled&&(model.showArchived||model.currentView!=="table"))return this.blank("records",model.showArchived?"No archived records":"No records yet",model.showArchived?"Archived records will appear here.":"Create a record or import data to get started.",!model.showArchived);
    // The table view keeps its header and add actions even with zero records, on every screen size.
    if(model.currentView==="list") return this.listView(rows,model);
    if(model.currentView==="kanban") return this.kanbanView(rows,model);
    if(model.currentView==="calendar") return this.calendarView(rows,model);
    // Table: Group by (a column, presentation only) or the board's own groups; archived records list flat.
    if(model.groupByColumn&&!model.showArchived)return this.columnGroupsView(rows,model);
    if(model.board.groups.length&&!model.showArchived)return this.boardGroupsView(rows,model);
    if(model.grouped&&model.groupColumn){return `<section class="data-region grouped-region">${[...new Set([...model.board.groups,...rows.map(r=>r[model.groupColumn.key]||"Ungrouped")])].map(g=>{const gr=rows.filter(r=>(r[model.groupColumn.key]||"Ungrouped")===g);return `<div class="group-block"><div class="group-title"><span class="group-marker"></span>${this.escape(g)} <small>${gr.length}</small></div>${this.table(gr,model,g==="Ungrouped"?"":g)}</div>`}).join("")}</section>`;}
    return `<section class="data-region"><div class="group-title"><span class="group-marker group-new"></span>All records <small>${rows.length}</small></div>${this.table(rows,model)}</section>`;
  }
  // Resolve a record's display fields through the board's columns, never fixed keys.
  fieldKeys(model){const cols=model.board.columns,dates=cols.filter(c=>c.type==="date");const due=model.dueColumn();return {status:model.statusColumn?.key,owner:model.ownerColumn?.key,priority:model.priorityColumn?.key,date:due?.key,dates:[due,...dates.filter(c=>c!==due)].filter(Boolean).map(c=>c.key),detail:(cols.find(c=>c.key==="notes")||cols.find(c=>c.type==="text"&&c.key!=="serial"))?.key};}
  listView(rows,model){const k=this.fieldKeys(model);return `<section class="modern-list">${rows.map(row=>`<button class="list-card" data-action="edit" data-id="${this.attr(row.id)}"><span class="record-avatar">${this.escape(String(row.serial||"R")[0])}</span><span><strong>${this.escape(row.serial||"Untitled")}</strong>${k.detail?`<small>${this.escape(row[k.detail]||(k.detail==="notes"?"No notes":""))}</small>`:""}</span><span class="list-meta">${k.status&&row[k.status]?`<b class="status-chip">${this.escape(row[k.status])}</b>`:""}${k.dates.length?this.date(k.dates.map(key=>row[key]).find(Boolean)):""}</span>${icon("chevron")}</button>`).join("")}</section>`;}
  kanbanView(rows,model){const k=this.fieldKeys(model);const key=model.statusColumn?.key||model.groupColumn?.key;const groups=[...new Set([...(model.statusColumn?.options?.length?model.statusColumn.options:[]),...rows.map(r=>r[key]||"Unassigned")])];return `<section class="kanban-board">${groups.map(g=>{const items=rows.filter(r=>(r[key]||"Unassigned")===g);return `<div class="kanban-column"><header><strong>${this.escape(g)}</strong><span>${items.length}</span></header><div>${items.map(r=>`<button class="kanban-card" data-action="edit" data-id="${this.attr(r.id)}"><strong>${this.escape(r.serial)}</strong>${k.owner?`<small>${this.escape(model.valueText(model.ownerColumn,r[k.owner])||"Unassigned")}</small>`:""}${k.priority?`<span>${this.escape(r[k.priority]||"")}</span>`:""}</button>`).join("")||'<p class="kanban-empty">No records</p>'}</div></div>`}).join("")}</section>`;}
  calendarView(rows,model){const k=this.fieldKeys(model);const dateKey=k.date||"received";const dated=rows.filter(r=>r[dateKey]);return `<section class="calendar-view"><div class="calendar-head"><strong>Records by date</strong><small>${dated.length} scheduled</small></div><div class="calendar-grid">${dated.sort((a,b)=>String(a[dateKey]).localeCompare(String(b[dateKey]))).map(r=>`<button class="calendar-record" data-action="edit" data-id="${this.attr(r.id)}"><time>${this.date(r[dateKey])}</time><span><strong>${this.escape(r.serial)}</strong><small>${this.escape(k.status?r[k.status]||"":"")}</small></span></button>`).join("")||`<div class="calendar-empty">${k.date?"Add a date to a record to see it here.":"Add a Date column to this board to see records by date."}</div>`}${rows.filter(r=>!r[dateKey]).map(r=>`<button class="calendar-record" data-action="edit" data-id="${this.attr(r.id)}"><time>No date</time><strong>${this.escape(r.serial)}</strong></button>`).join("")}</div></section>`;}

  // Large boards keep only a window of rows in the page (every row is a few hundred elements and every update rebuilds
  // the table). Presentation only: search, filters, counts, selection and exports still use all the loaded records.
  static LARGE_BOARD_ROWS = 200; static ROW_WINDOW = 50; static ROW_WINDOW_NEXT_GROUP = 5; static ROW_HEIGHT = 40;
  // A board's own groups keep only the rows near the viewport from this many rows on (BoardGroups.groupRowsHtml, moved
  // by AppController.syncVirtual as the table scrolls). The flat list and a view's Group by keep their "Show more" pages
  // from LARGE_BOARD_ROWS. Printing draws every row (printAll).
  static VIRTUAL_ROWS = 100;
  // The height of n rows that a spacer stands in for: the rows' pitch (height + the table's row gap) as measured, less
  // the gap the spacer row has itself, so the scroll height and every row's position match a fully drawn table.
  spacerHeight(n) { const pitch = this.rowPitch || this.rowHeight || AppView.ROW_HEIGHT, gap = this.rowPitch ? this.rowGap || 0 : 0; return n > 0 ? Math.max(0, n * pitch - gap) : 0; }
  rowLimit(model,key,size=AppView.ROW_WINDOW){return this.rowLimits?.get(`${model.board?.id}|${key}`)||size;}
  showMoreRows(model,key,current){(this.rowLimits||=new Map()).set(`${model.board?.id}|${key}`,Number(current)+AppView.ROW_WINDOW);}
  moreRowsRow(model,key,shown,total){
    return `<tr class="quick-add-row rows-more-row"><td></td><td colspan="${model.visibleColumns.length + model.systemColumnCount + 2}"><button type="button" class="button secondary small" data-action="rows-show-more" data-key="${this.attr(key)}" data-shown="${shown}">Show ${Math.min(AppView.ROW_WINDOW,total-shown)} more</button> <span class="empty-table-note">${shown.toLocaleString()} of ${total.toLocaleString()} shown</span></td></tr>`;
  }
  // bodies: board groups render one table (one header) with a <tbody> per group (BoardGroups.js).
  table(rows, model, group="", bodies=null) {
    const columns=model.visibleColumns, empty=!rows.length;
    // The visible columns' own widths: wide boards keep room for the "+" after the last column (ui-foundation.css).
    const columnsWidth=columns.reduce((sum,column)=>sum+this.colWidth(column),0);
    const windowKey=`all:${group}`, flatLimit=rows.length>AppView.LARGE_BOARD_ROWS?this.rowLimit(model,windowKey):rows.length, flatRows=rows.slice(0,flatLimit);
    const sorted=(key)=>model.sortKey===key&&!model.manualSort, filtered=(key)=>model.isColumnFiltered?model.isColumnFiltered(key):model.columnFilter?.key===key;
    const header=(column)=>{const label=this.escape(column.label),type=model.columnType(column.type)?.label||column.type,primary=column.key==="serial";return `<th data-column-key="${this.attr(column.key)}" class="${primary?"is-primary":"is-movable"}" ${sorted(column.key)?`aria-sort="${model.sortDirection==="asc"?"ascending":"descending"}"`:""} style="width:${this.colWidth(column)}px;min-width:${this.colWidth(column)}px"><div class="column-header" ${primary?"":`title="Drag to reorder"`}><span class="column-type-glyph" title="${this.escape(type)}" aria-hidden="true">${icon(columnTypeIcons[column.type]||"text")}</span><span class="column-label" title="${this.attr(column.description||column.label)}">${label}</span><button class="column-info-button" data-action="column-info" data-key="${this.attr(column.key)}" aria-label="About ${label}" title="${this.attr(this.columnGuidance(column))}">${icon("info")}</button>${sorted(column.key)?`<span class="column-indicator" title="Sorted ${model.sortDirection==="asc"?"ascending":"descending"}">${icon(model.sortDirection==="asc"?"arrowUp":"arrowDown")}</span>`:""}${filtered(column.key)?`<span class="column-indicator is-filter" title="Filtered">${icon("filter")}</span>`:""}${column.connection ? '<i class="connected-dot" title="Connection configured"></i>' : ""}<button class="column-menu-button" data-action="column-menu" data-key="${this.attr(column.key)}" aria-haspopup="menu" aria-label="Column options for ${label}">${icon("more")}</button></div><button class="column-resizer" data-action="resize-column" data-key="${this.attr(column.key)}" aria-label="Resize ${label}" title="Drag to resize; arrow keys to adjust"></button></th>`;};
    return `<div class="table-wrap ${empty?"is-empty":""}" tabindex="-1" role="region" aria-label="Records table, scroll to see more columns"><table class="editable-table" style="--columns-width:${columnsWidth}px"><thead><tr><th class="check-col"><input type="checkbox" aria-label="Select all records in this view, up to 5,000" data-action="select-all" ${!empty&&model.selected.size&&((viewRows)=>viewRows.length&&viewRows.every((row) => model.selected.has(row.id)))(model.visibleRows) ? "checked" : ""} ${empty&&!(model.serverView?.total>0)?"disabled":""}></th>${columns.map(header).join("")}${model.recordIdShown?this.recordIdHeader(model):""}${this.addColumnHeader(model)}<th class="actions-col"><span class="sr-only">Record actions</span></th></tr></thead>${bodies ?? `<tbody>${flatRows.map((row) => this.row(row, model)).join("")}${flatRows.length<rows.length?this.moreRowsRow(model,windowKey,flatRows.length,rows.length):""}${this.quickAddRow(model, group, empty)}</tbody>`}</table></div>`;
  }
  quickAddRow(model, group = "", empty = false) {
    return `<tr class="quick-add-row"><td></td><td colspan="${model.visibleColumns.length + model.systemColumnCount + 2}"><button data-action="inline-add" data-group="${this.escape(group)}">${icon("plus")} Add record</button>${empty?`<span class="empty-table-note">No records yet</span>`:""}</td></tr>`;
  }
  row(row, model) {
    return `<tr data-record-context="${this.attr(row.id)}" class="${model.selected.has(row.id) ? "is-selected" : ""} ${row.pinned?"is-pinned":""}"><td class="check-col row-select-cell"><button type="button" class="row-drag-handle" data-action="row-drag" data-id="${this.attr(row.id)}" aria-label="Reorder ${this.escape(row.serial)}" title="Drag row to reorder. Alt + arrow keys also moves this row.">${icon("grip")}</button><input type="checkbox" aria-label="Select ${this.escape(row.serial)}" data-action="select" data-id="${this.attr(row.id)}" ${model.selected.has(row.id) ? "checked" : ""}></td>${model.visibleColumns.map((column) => this.cell(row,column,model)).join("")}${model.recordIdShown?this.recordIdCell(row,model):""}<td class="add-column-col" aria-hidden="true"></td><td class="row-actions"><button class="row-open-button row-action" data-action="edit" data-id="${this.attr(row.id)}" aria-label="Open ${this.escape(row.serial||"record")}">${icon("expand")}</button><button class="row-more-button row-action" data-action="record-menu" data-id="${this.attr(row.id)}" aria-label="More actions for ${this.escape(row.serial||"record")}">${icon("more")}</button></td></tr>`;
  }


  // ---- Read-mode cells. Each cell is a focusable button; editing swaps in an editor for that one cell only.
  tone(value){
    const known={"new":"slate","in progress":"blue","working":"blue","working on it":"blue","doing":"blue","waiting":"amber","review":"amber","pending":"amber","on hold":"amber","completed":"green","done":"green","clear":"green","approved":"green","cancelled":"gray","canceled":"gray","defective":"red","stuck":"red","blocked":"red","low":"slate","medium":"amber","high":"orange","critical":"red","urgent":"red"};
    const key=String(value||"").trim().toLowerCase(); if(known[key])return known[key];
    const tones=["blue","teal","purple","pink","amber","green","orange","slate"]; let hash=0; for(const ch of key)hash=(hash*31+ch.charCodeAt(0))>>>0; return tones[hash%tones.length];
  }
  // A full-cell label (Status, Priority, single Dropdown): the label's colour fills the cell, text stays readable.
  cellLabel(value,color=""){const bg=HEX_COLOR.test(color)?color:TONE_HEX[this.tone(value)]||TONE_HEX.slate;return `<span class="cell-label" style="--label-bg:${bg};--label-fg:${readableOn(bg)}">${this.escape(value)}</span>`;}
  columnGuidance(column){return column.description||COLUMN_GUIDANCE[column.type]||"";}
  // Column System C1: helpers for ColumnPicker / ColumnMenu / ColumnSettings (their own files), and those modules,
  // created once. Each is optional: without its file the older screens below are used.
  iconHtml(name){return icon(name);}
  columnTypeIcon(type){return icon(columnTypeIcons[type]||"text");}
  columnPlaceholder(type){return COLUMN_GUIDANCE[type]||"What belongs in this column?";}
  get columnPicker(){return window.ColumnPicker?(this._columnPicker??=new ColumnPicker(this)):null;}
  get columnMenu(){return window.ColumnMenu?(this._columnMenu??=new ColumnMenu(this)):null;}
  get columnSettings(){return window.ColumnSettings?(this._columnSettings??=new ColumnSettings(this)):null;}
  // The header's "+" (after the last column): hidden for people who can't add columns, disabled at the 200-column limit.
  addColumnHeader(model){const perm=window.ColumnMenu?ColumnMenu.permissions(model):{edit:true};if(!perm.edit)return `<th class="add-column-col" aria-hidden="true"></th>`;const full=model.board.columns.length>=200;return `<th class="add-column-col"><button class="add-column-button" data-action="add-column" aria-label="${full?"Add column (this board has the maximum 200 columns)":"Add column"}" ${full?'title="This board has the maximum 200 columns"':""} aria-haspopup="dialog" ${full?"disabled":""}>${icon("plus")}</button></th>`;}
  showColumnSettings(model,key,options={}){const html=this.columnSettings?.html(model,key,options);if(html)document.querySelector("#overlay-root").innerHTML=html;else this.showColumnEditor(model,key);}
  pill(value,color=""){ return `<span class="pill" data-tone="${this.tone(value)}" ${HEX_COLOR.test(color)?`style="--tone:${color}"`:""}>${this.escape(value)}</span>`; }
  // Several assignees: up to three avatars, then the name (one person) or a count.
  people(list,model){
    const names=list.map((v)=>model.personName(v)), shown=names.slice(0,3);
    const avatars=shown.map((n,i)=>`<span class="person-avatar ${model.isUserRef(list[i])&&model.people.get(list[i])?.isYou?"is-you":""}" aria-hidden="true">${this.escape(this.initials(n))}</span>`).join("");
    return `<span class="person people-stack" title="${this.escape(names.join(", "))}"><span class="avatar-stack">${avatars}${names.length>3?`<span class="person-avatar is-more" aria-hidden="true">+${names.length-3}</span>`:""}</span><span class="person-name">${this.escape(names.length===1?model.personLabel(list[0]):`${names.length} people`)}</span></span>`;
  }
  // Numbers: grouped for reading (1,234.5); the stored value is unchanged.
  number(value){const n=Number(value);return Number.isFinite(n)&&String(value).trim()!==""?FORMATS.number.format(n):String(value);}
  // A column's display settings (G3; ColumnTypes.displayText): the formatted text, or null for today's rendering. Display
  // only: the cell's data-value, title, editor, sorting, filters, search and CSV keep the stored value.
  formatted(column,value){if(!column?.settings)return null;try{return window.ColumnTypes?.displayText?.(column,value)??null;}catch{return null;}}
  layout(column){if(!column?.settings)return null;try{return window.ColumnTypes?.cellLayout?.(column)||null;}catch{return null;}}
  initials(name){ const parts=String(name||"").trim().split(/\s+/).filter(Boolean); return ((parts[0]?.[0]||"")+(parts.length>1?parts[1][0]:parts[0]?.[1]||"")).toUpperCase()||"?"; }
  person(name){ return `<span class="person"><span class="person-avatar" aria-hidden="true">${this.escape(this.initials(name))}</span><span class="person-name">${this.escape(name)}</span></span>`; }
  isChoiceColumn(column){ return ["status","priority","dropdown","group","owner"].includes(column.type); }
  cellText(row,column){ const value=row[column.key]; if(column.type==="connect"){const access=this.model?.accessState?this.model.accessState(column.key):this.model?.relatedAccess?.(column.key);if(access==="restricted"||access==="broken")return ""; /* S0-B / C3.0-a: no count in labels either */ const ids=this.model?.valueList?.(value)||[],known=this.model?.relatedKnown?.(row,column.key);return ids.map((id)=>this.model.linkedName(id)?.name||(known?"":"linked record")).filter(Boolean).join(", ");} if(column.type==="mirror"){const v=this.model?.relatedFor?.(row)?.[column.key];return Array.isArray(v)?v.join(", "):v===null||v===undefined?"":String(v);} if(column.type==="files"){const n=this.model?.attachmentsFor?.(row.id,column.key).length||0;return n?`${n} file${n===1?"":"s"}`:"";} if(column.type==="checkbox")return value?"checked":"not checked"; if(column.type==="date"&&value)return this.formatted(column,value)??this.date(value); if(this.model?.isMultiColumn?.(column))return this.model.valueText(column,value); return String(value??"").trim(); }
  cellDisplay(row,column,model){
    const value=row[column.key], has=model.hasValue(value), hint=EMPTY_HINT[column.type]||"", empty=(text="")=>`<span class="cell-empty" ${hint?`data-hint="${this.attr(hint)}"`:""}>${text}</span>`;
    if(model.isPendingDefault?.(row,column.key))return `<span class="cell-pending-default" title="This record gets the column's default when the conversion finishes.">Default pending</span>`;
    if(column.type==="files")return this.filesCell(model,row,column);
    if(column.type==="connect"||column.type==="mirror")return this.relationDisplay(row,column,model);
    if(model.isMultiColumn(column)&&column.type==="dropdown"){const list=model.valueList(value);return list.length?`<span class="chip-list" title="${this.attr(list.join(", "))}">${list.slice(0,3).map((v)=>this.pill(v,model.optionColor(column,v))).join("")}${list.length>3?`<span class="chip-more">+${list.length-3}</span>`:""}</span>`:empty();}
    if(["status","priority","dropdown"].includes(column.type))return has?this.cellLabel(value,model.optionColor(column,value)):empty();
    if(column.type==="group")return has?this.pill(value):empty();
    if(column.type==="owner"){const list=model.valueList(value);return list.length?this.people(list,model):`<span class="cell-empty people-empty" data-hint="Assign">${icon("people")}</span>`;}
    if(column.type==="checkbox")return `<span class="cell-checkbox ${value?"is-checked":""}" aria-hidden="true">${icon("work")}</span>`;
    if(column.type==="date")return has?`<span class="cell-date">${icon("calendar")}<span>${this.escape(this.formatted(column,value)??this.date(value))}</span></span>`:empty();
    if(column.type==="number")return has?`<span class="cell-number" title="${this.escape(value)}">${this.escape(this.formatted(column,value)??this.number(value))}</span>`:empty();
    if(column.type==="link"&&has){const shown=this.formatted(column,value);if(shown!==null)return `<span class="cell-text" title="${this.escape(value)}">${this.escape(shown)}</span>`;}
    return has?`<span class="cell-text">${this.escape(value)}</span>`:empty(column.key==="serial"?"Untitled":"");
  }
  cell(row,column,model){
    const value=row[column.key], text=this.cellText(row,column), href=["link","email","phone"].includes(column.type)?this.safeHref(value,column.type):"";
    // An existing link with a scheme JARC never opens (javascript:, data:, file:…): plain text plus a small, non-clickable flag.
    const unsafe=!href&&column.type==="link"&&this.unsafeLink(value);
    const role=column.type==="checkbox"?`role="checkbox" aria-checked="${Boolean(value)}"`:this.isChoiceColumn(column)?'aria-haspopup="menu"':column.type==="files"?'aria-haspopup="dialog"':"";
    const fill=["status","priority"].includes(column.type)||(column.type==="dropdown"&&!model.isMultiColumn(column));
    const lay=this.layout(column), layout=lay?`${lay.align==="left"?" is-align-left":""}${lay.wrap?" is-wrap":""}`:"";
    // O-1: a change of this cell waits for Retry (failed) or for a check (unconfirmed). The cell shows the saved value; the
    // corner mark (title, aria-label, and the button's description) says what was typed.
    const pend=model.pendingMark?.(row.id,column.key), pendId=pend?`pending-${String(row.id)}-${column.key}`.replace(/[^\w-]/g,"_"):"";
    const pendNote=pend?(pend.unconfirmed?`Not confirmed yet: ${AppView.clip(pend.text)} — Check from the save status`:`Not saved yet: ${AppView.clip(pend.text)} — Retry from the save status`):"";
    return `<td class="cell ${column.type==="number"?"is-number":""} ${fill?"cell-fill":""}${layout}${pend?` cell-pending ${pend.unconfirmed?"is-unconfirmed":"is-failed"}`:""}" data-column-key="${this.attr(column.key)}" data-type="${this.attr(column.type)}" data-value="${this.escape(column.type==="checkbox"?String(Boolean(value)):String(value??""))}" style="max-width:${this.colWidth(column)}px"><button type="button" class="cell-display" data-action="cell-open" data-id="${this.attr(row.id)}" data-field="${this.attr(column.key)}" ${role} aria-label="${this.escape(column.label)}: ${this.escape(text||"empty")}"${pend?` aria-describedby="${this.attr(pendId)}"`:""}>${this.cellDisplay(row,column,model)}</button>${pend?`<span class="cell-pending-mark" id="${this.attr(pendId)}" role="img" title="${this.escape(pendNote)}" aria-label="${this.escape(pendNote)}"></span>`:""}${href?`<a class="cell-link" href="${this.attr(href)}" ${column.type==="link"?'target="_blank" rel="noopener noreferrer"':""} aria-label="${column.type==="email"?"Send email":column.type==="phone"?"Call":"Open link in a new tab"}">${icon(column.type==="email"?"mail":column.type==="phone"?"phone":"external")}</a>`:""}${unsafe?`<span class="cell-link-unsafe" title="Not opened: only http, https, mailto and tel links can be opened">Unsafe link</span>`:""}${column.key==="serial"&&this.commentsEnabled?this.commentButton(model,row):""}</td>`;
  }
  cellInput(row,column){
    const value=String(row[column.key]??""), attrs=`class="cell-input" data-action="cell-input" data-id="${this.attr(row.id)}" data-field="${this.attr(column.key)}" data-original="${this.escape(value)}" aria-label="Edit ${this.escape(column.label)}" ${column.required?"required":""}`;
    if(column.key==="notes")return `<textarea ${attrs} rows="3">${this.escape(value)}</textarea>`;
    const type={date:"date",number:"number",email:"email",phone:"tel",link:"url"}[column.type]||"text";
    return `<input ${attrs} type="${type}" value="${this.escape(value)}" ${type==="number"?'step="any"':""} placeholder="${column.key==="serial"?"Untitled":""}">`;
  }
  draftRow(model,group=""){
    return `<tr class="draft-row" data-group="${this.escape(group)}"><td class="check-col"></td>${model.visibleColumns.map(c=>c.key==="serial"?`<td class="cell is-editing"><input class="cell-input" data-action="draft-input" placeholder="Type a name, press Enter" title="Enter saves · Tab saves and moves on · Esc cancels" aria-label="New record name" maxlength="200" autocomplete="off"></td>`:`<td class="cell"></td>`).join("")}${model.recordIdShown?'<td class="record-id-cell"></td>':""}<td class="add-column-col"></td><td class="row-actions"></td></tr>`;
  }
  cellOptions(model,column){
    if(column.type!=="owner")return model.effectiveOptions(column);
    // Signed-in mode: colleagues from the server directory. Browser-only mode: this browser's contacts.
    if(model.people.size)return [...model.people.keys()];
    return [...new Set([model.profile.name,...model.members.map(m=>m.name)].filter(Boolean).map(String))];
  }
  // Cell picker. Single-value columns: choosing an option saves and closes. People and multi-select Dropdowns: each
  // tap adds or removes that value (saved straight away) and the picker stays open; Done closes it.
  showCellOptions(model,row,column,{query="",loading=false}={}){
    if(loading&&column.type==="owner"){document.querySelector("#overlay-root").innerHTML=`<div class="popover cell-options-popover" role="menu" aria-label="${this.escape(column.label)}" aria-busy="true" data-cell="${this.attr(row.id)}:${this.attr(column.key)}"><div class="popover-title"><strong>${this.escape(column.label)}</strong><small>Loading people…</small></div><div class="option-scroll" role="status">${Array.from({length:3},()=>'<span class="skeleton-option"><span class="skeleton skeleton-avatar"></span><span class="skeleton skeleton-text"></span></span>').join("")}<span class="sr-only">Loading people…</span></div></div>`;return;}
    const multi=model.isMultiColumn(column), chosen=multi?model.valueList(row[column.key]):[String(row[column.key]??"")].filter(Boolean);
    const options=this.cellOptions(model,column), list=[...new Set([...chosen.filter((v)=>!options.includes(v)),...options])];
    const label=(o)=>column.type==="owner"?model.personLabel(o):o;
    const ids=`data-id="${this.attr(row.id)}" data-field="${this.attr(column.key)}"`;
    const item=(o)=>{const on=chosen.includes(o);return `<button role="${multi?"menuitemcheckbox":"menuitemradio"}" aria-checked="${on}" class="cell-option ${on?"is-selected":""}" data-action="${multi?"toggle-cell-option":"set-cell-option"}" ${ids} data-value="${this.escape(o)}" data-label="${this.escape(label(o).toLowerCase())}">${column.type==="owner"?this.person(model.personLabel(o)):this.pill(o,column.type==="group"?"":model.optionColor(column,o))}${on?`<span class="option-check">${icon("work")}</span>`:""}</button>`;};
    const searchable=multi||column.type==="owner"||list.length>6;
    const empty=loading?'<p class="popover-copy" role="status">Loading people…</p>':column.type==="owner"?'<p class="popover-copy">No one to assign yet. Colleagues appear here once they have signed in to JARC.</p>':'<p class="popover-copy">No options yet.</p>';
    const editable=["status","priority","dropdown"].includes(column.type);
    const footer=[chosen.length?`<button data-action="set-cell-option" ${ids} data-value="">${icon("close")} Clear</button>`:"",editable?`<button data-action="edit-column-options" data-key="${this.attr(column.key)}">${icon("edit")} Edit labels</button>`:"",multi?`<button class="popover-done" data-action="close-overlay">Done</button>`:""].filter(Boolean).join("");
    document.querySelector("#overlay-root").innerHTML=`<div class="popover cell-options-popover" role="menu" aria-label="${this.escape(column.label)}" data-cell="${this.attr(row.id)}:${this.attr(column.key)}"><div class="popover-title"><strong>${this.escape(column.label)}</strong>${multi?`<small>${chosen.length?`${chosen.length} selected`:"Choose one or more"}</small>`:""}</div>${searchable?`<label class="option-search">${icon("search")}<input type="search" data-action="cell-option-search" value="${this.escape(query)}" placeholder="${column.type==="owner"?"Search people":"Search options"}" aria-label="${column.type==="owner"?"Search people":"Search options"}" autocomplete="off"></label>`:""}<div class="option-scroll">${list.map(item).join("")||empty}<p class="popover-copy option-no-match" hidden>No matches.</p></div>${footer?`<div class="popover-footer">${footer}</div>`:""}</div>`;
    const popover=document.querySelector(".cell-options-popover"); if(query)this.filterOptions(popover,query);
    (popover.querySelector('[data-action="cell-option-search"]')||popover.querySelector('.cell-option.is-selected')||popover.querySelector('.cell-option'))?.focus({preventScroll:true});
  }
  filterOptions(popover,query){const q=String(query||"").trim().toLowerCase();let shown=0;popover.querySelectorAll(".cell-option").forEach((b)=>{const hit=!q||b.dataset.label.includes(q);b.hidden=!hit;if(hit)shown++;});const none=popover.querySelector(".option-no-match");if(none)none.hidden=shown>0||!popover.querySelectorAll(".cell-option").length;}
  // Basic column filter dialog; the operators depend on the column type.
  filterOps(column){
    if(this.isChoiceColumn(column))return [["in","is any of"]];
    if(column.type==="checkbox")return [["checked","is checked"],["unchecked","is not checked"]];
    if(column.type==="number")return [["eq","="],["gt",">"],["lt","<"],["empty","is empty"],["not-empty","is not empty"]];
    if(column.type==="date")return [["on","is on"],["before","is before"],["after","is after"],["empty","is empty"],["not-empty","is not empty"]];
    return [["contains","contains"],["equals","is"],["empty","is empty"],["not-empty","is not empty"]];
  }
  showColumnFilter(model,key){
    const column=model.board.columns.find(c=>c.key===key); if(!column)return;
    const rule=model.columnFilter?.key===key?null:model.columnRule?.(key), active=model.columnFilter?.key===key?model.columnFilter:BoardModel.columnFilterFromRule(rule,column), advancedOnly=Boolean(rule&&!active), ops=this.filterOps(column), choice=this.isChoiceColumn(column);
    const values=choice?[...new Set([...(column.type==="owner"?["@me"]:[]),...(Array.isArray(active?.value)?active.value:[]),...this.cellOptions(model,column),...model.rows.flatMap(r=>model.isMultiColumn(column)?model.valueList(r[key]):[String(r[key]??"")]).filter(Boolean)])]:[];
    const chosen=new Set(Array.isArray(active?.value)?active.value:[]);
    const inputType={number:"number",date:"date"}[column.type]||"text";
    this.overlay(`<form class="modal small-modal column-filter" data-action="column-filter-form"><div class="modal-head"><div><div class="eyebrow">Filter</div><h2>${this.escape(column.label)}</h2></div>${this.closeButton()}</div>${advancedOnly?`<p class="menu-note column-filter-advanced">This column has a condition only Advanced filters can show. Applying a filter here replaces it.</p>`:""}<input type="hidden" name="key" value="${this.attr(column.key)}">${choice?`<input type="hidden" name="op" value="in"><fieldset class="filter-values"><legend>Show records where ${this.escape(column.label)} is any of</legend>${values.map(v=>`<label class="checkbox-field"><input type="checkbox" name="value" value="${this.escape(v)}" ${chosen.has(v)?"checked":""}><span>${column.type==="owner"?this.escape(v==="@me"?"Me (whoever is viewing)":model.personLabel(v)):this.pill(v,model.optionColor(column,v))}</span></label>`).join("")||"<p>No values yet.</p>"}</fieldset>`:`<div class="form-grid"><label>Condition<select name="op">${ops.map(([v,t])=>`<option value="${v}" ${active?.op===v?"selected":""}>${t}</option>`).join("")}</select></label>${column.type==="checkbox"?"":`<label>Value<input name="value" type="${inputType}" value="${this.escape(active&&!Array.isArray(active.value)?active.value:"")}" ${inputType==="number"?'step="any"':""} autofocus></label>`}</div>`}<div class="modal-actions">${active?`<button type="button" class="button secondary" data-action="clear-column-filter" data-key="${this.attr(column.key)}">Clear filter</button>`:""}<span class="modal-spacer"></span><button type="button" class="button secondary" data-action="close-overlay">Cancel</button><button class="button primary">Apply filter</button></div></form>`);
  }
  filterSummary(model){
    const f=model.columnFilter, column=f&&model.board.columns.find(c=>c.key===f.key); if(!column)return "";
    const op=Object.fromEntries(this.filterOps(column))[f.op]||f.op, value=Array.isArray(f.value)?f.value.map(v=>column.type==="owner"?this.model.personName(v):v).join(", "):["empty","not-empty","checked","unchecked"].includes(f.op)?"":column.type==="date"?this.date(f.value):f.value;
    return `${column.label} ${op}${value?" "+value:""}`;
  }
  crossBoardTable(rows) { return `<div class="table-wrap"><table><thead><tr><th>Record</th><th>Board</th><th>Workspace</th><th>Status</th><th>Priority</th><th>Due</th></tr></thead><tbody>${rows.map((row) => `<tr><td><button class="link-button" data-action="open-record-editor" data-id="${this.attr(row.id)}" data-board="${this.attr(row.boardId)}" data-workspace="${this.attr(row.workspaceId)}">${this.escape(row.serial)}</button></td><td>${this.escape(row.boardName)}</td><td>${this.escape(row.workspaceName||this.workspaceName(row.workspaceId))}</td><td>${row.status?`<span class="status status-${this.attr(String(row.status).toLowerCase())}">${this.escape(row.status)}</span>`:"-"}</td><td>${this.escape(row.priority||"-")}</td><td>${this.date(row.dueDate)}</td></tr>`).join("")}</tbody></table></div>`; }
  workspaceName(id) { return this.model?.workspaces.find(w=>w.id===id)?.name||"Workspace"; }
  blank(type, title, text, action = false) { return `<section class="empty-state ${type}"><div class="empty-visual"><span></span><span></span><span></span></div><h2>${title}</h2><p>${text}</p>${action ? `<button class="button primary" data-action="new-item">${icon("plus")} New record</button><button class="button secondary" data-action="import">${icon("import")} Import data</button>` : ""}</section>`; }

  showBoardForm(board,model=this.model) {
    this.overlay(`<form class="modal small-modal" data-action="board-form"><div class="modal-head"><div><div class="eyebrow">Workspace board</div><h2>${board?"Edit board":"Create board"}</h2></div>${this.closeButton()}</div><input type="hidden" name="id" value="${this.attr(board?.id||"")}"><div class="form-grid"><label class="full">Board name<input name="name" required maxlength="80" value="${this.escape(board?.name||"")}" placeholder="e.g. Service requests" autofocus></label>${!board?`<label class="full">Workspace<select name="workspace">${model.workspaces.filter(w=>!w.archived).map(w=>`<option value="${this.attr(w.id)}" ${w.id===model.workspace.id?"selected":""}>${this.escape(w.name)}</option>`).join("")}</select></label><label class="full">Start with<select name="template"><option value="blank">Blank — one Item column, add your own</option><option value="inventory">Inventory — ownership, invoices and dates</option><option value="tickets">Tickets — status, priority and deadlines</option><option value="projects">Projects — ownership and progress</option></select></label>`:""}<label class="full">Description<textarea name="description" rows="3" placeholder="What will this board help you manage?">${this.escape(board?.description||"")}</textarea></label></div><div class="modal-actions"><button type="button" class="button secondary" data-action="close-overlay">Cancel</button><button class="button primary">${board?"Save board":"Create board"}</button></div></form>`);
  }

  showWorkspaceMenu(model) { document.querySelector("#overlay-root").innerHTML = `<div class="popover workspace-popover"><div class="popover-title"><strong>Switch workspace</strong><small>${model.workspaces.length} workspaces</small></div><label class="workspace-search">${icon("search")}<input placeholder="Search workspaces..." data-action="workspace-search"></label><div class="workspace-list">${model.workspaces.filter(w=>!w.archived).map((space) => `<button data-action="switch-workspace" data-id="${this.attr(space.id)}" class="${space.id === model.currentWorkspaceId ? "selected" : ""}"><span class="workspace-icon ${this.isCustomIcon(space.icon)?"has-custom-icon":""}" style="background:${this.cssColor(space.color)}">${this.workspaceIcon(space)}</span><span><strong>${this.escape(space.name)}</strong><small>${space.boards.length} boards</small></span>${space.id === model.currentWorkspaceId ? "✓" : ""}</button>`).join("")}</div><div class="popover-footer"><button data-action="create-workspace">${icon("plus")} Create workspace</button><button data-action="workspace-manage">${icon("settings")} Manage workspaces</button></div></div>`; }
  showWorkspaceForm() { document.querySelector("#overlay-root").innerHTML = `<div class="overlay" data-action="close-overlay"><form class="modal workspace-form" data-action="workspace-form"><div class="modal-head"><div><div class="eyebrow">New workspace</div><h2>Create workspace</h2></div><button type="button" class="icon-button" data-action="close-overlay">${icon("close")}</button></div><p class="modal-intro">Create a separate space for a team, department, or workflow.</p><div class="form-grid"><label class="full">Workspace name<input name="name" required maxlength="40" placeholder="e.g. Finance"></label><label>Icon<input name="icon" maxlength="2" value="W" placeholder="W"></label><label>Color<input name="color" type="color" value="#0f9489"></label><label class="full">Description<textarea name="description" rows="3" placeholder="What is this workspace for?"></textarea></label></div><div class="modal-actions"><button type="button" class="button secondary" data-action="close-overlay">Cancel</button><button class="button primary" type="submit">Create workspace</button></div></form></div>`; }
  showRecordMenu(row, model = null) { const recordId=model?.recordIdOf?.(row), api=recordId&&this.apiTokensPanel?.visible(); document.querySelector("#overlay-root").innerHTML = `<div class="popover record-menu-popover"><button data-action="edit" data-id="${this.attr(row.id)}">${icon("edit")} Edit record</button>${recordId?`<button data-action="copy-record-id" data-id="${this.attr(row.id)}">${icon("copy")} Copy Record ID</button>`:""}${api?`<button data-action="apitok-record-info" data-id="${this.attr(row.id)}">${icon("info")} API Information</button>`:""}<button data-action="duplicate-record" data-id="${this.attr(row.id)}">${icon("copy")} Duplicate</button><button data-action="pin-item" data-id="${this.attr(row.id)}">${row.pinned?"Unpin":"Pin"} record</button>${this.model?.board?.groups?.length&&!this.model.board.source?.readOnly?`<button data-action="group-pick" data-id="${this.attr(row.id)}">${icon("group")} Move to group</button>`:""}<button data-action="move-record-board" data-id="${this.attr(row.id)}">${icon("board")} Move to board</button><button data-action="archive-item" data-id="${this.attr(row.id)}">${row.archived?"Restore":"Archive"}</button>${row.archived?"":`<button class="danger" data-action="delete" data-id="${this.attr(row.id)}">${icon("trash")} Delete</button>`}</div>`; }
  showBoardMenu(board,{current=false,archivedCount=0}={}) { document.querySelector("#overlay-root").innerHTML = `<div class="popover board-popover">${current?`<button class="overflow-narrow" data-action="import">${icon("import")} Import records</button><button class="overflow-narrow" data-action="export" ${this.model?.rows?.length?"":"disabled"}>${icon("export")} Export records</button><div class="overflow-narrow menu-separator" role="separator"></div><button data-action="board-about" aria-haspopup="dialog">${icon("info")} About this board</button><button data-action="edit-description">${icon("edit")} Edit description</button><button data-action="archived-view">${icon("archive")} Archived records <small class="menu-count">${archivedCount}</small></button><div class="menu-separator" role="separator"></div>`:""}<button data-action="open-board" data-id="${this.attr(board.id)}">${icon("board")} Open</button><button data-action="favorite-board" data-id="${this.attr(board.id)}">${icon("star")} ${board.favorite?"Unpin":"Pin"}</button>${this.boardLinks?`<button data-action="copy-board-link" data-id="${this.attr(board.id)}">${icon("link")} Copy board link</button>`:""}${this.apiTokensPanel?.visible()?`<button data-action="apitok-copy-board" data-id="${this.attr(board.id)}">${icon("copy")} Copy Board ID</button><button data-action="apitok-board-info" data-id="${this.attr(board.id)}">${icon("info")} API Information</button>`:""}<button data-action="rename-board" data-id="${this.attr(board.id)}">${icon("edit")} Rename</button>${board.source?.readOnly?"":`<button data-action="icon-picker" data-kind="board" data-id="${this.attr(board.id)}">${icon("sparkles")} Change icon</button>`}<button data-action="duplicate-board" data-id="${this.attr(board.id)}">${icon("copy")} Duplicate</button><button data-action="move-board" data-id="${this.attr(board.id)}">${icon("board")} Move to workspace</button><button data-action="archive-board" data-id="${this.attr(board.id)}">${icon("archive")} ${board.archived?"Restore":"Archive"}</button><button class="danger" data-action="delete-board" data-id="${this.attr(board.id)}">${icon("trash")} Delete</button></div>`; }
  showSettings(model,section=model.settings.settingsSection||"appearance") {
    const sections=[["account","Account","people"],["profile","Profile","people"],["appearance","Appearance","sun"],["notifications","Notifications","bell"],["workspace","Workspace","board"],["members","Members","people"],["permissions","Permissions","lock"],["data","Data","records"],["security","Security","lock"]];
    // Account Management (Phase M4.3): only for the Super Admin, or the configured administrator before claiming it.
    if(this.accountsPanel?.visible())sections.splice(1,0,["accounts","Account Management","people"]);
    if(section==="accounts"&&!this.accountsPanel?.visible())section="account";
    // API Tokens: only when this server has them switched on. The item opens the Developer Center (AppController, settings-section).
    if(this.apiTokensPanel?.visible())sections.push(["api-tokens","API Tokens","lock"]);
    else if(section==="api-tokens")section="account";
    const toggle=(key,title,help)=>`<label class="setting-row"><span><strong>${title}</strong><small>${help}</small></span><input type="checkbox" data-action="setting" data-key="${key}" ${model.settings[key]?"checked":""}></label>`;
    let body="";
    if(section==="appearance"&&this.appearanceSection)body=this.appearanceSection(model,toggle);
    else if(section==="appearance")body=`<h3>Theme</h3><p>Choose how JARC looks on this device.</p><div class="theme-grid">${["light","dark","system"].map(t=>`<button class="theme-option ${model.settings.theme===t?"selected":""}" data-action="theme" data-theme="${t}"><span class="theme-preview ${t}"><i></i><i></i><i></i></span><strong>${this.cap(t)}</strong></button>`).join("")}</div><label class="setting-row"><span><strong>Interface density</strong><small>Comfortable spacing or compact rows</small></span><select data-action="setting-select" data-key="density"><option ${model.settings.density==="comfortable"?"selected":""}>Comfortable</option><option ${model.settings.density==="compact"?"selected":""}>Compact</option></select></label><label class="setting-row"><span><strong>Text size</strong><small>Adjust text throughout the workspace</small></span><select data-action="setting-select" data-key="fontSize">${["small","normal","large"].map(v=>`<option ${model.settings.fontSize===v?"selected":""}>${this.cap(v)}</option>`).join("")}</select></label>${toggle("showIcons","Sidebar icons","Recognizable shortcuts in your navigation")}${toggle("showBoardCounts","Board counts","Show record counts beside boards")}${toggle("stickyFirstColumn","Sticky record name","Keep record names in view as you scroll")}${toggle("highContrast","High contrast","Stronger text and separators")}`;
    if(section==="workspace"&&!model.workspace)body=`<h3>No workspace yet</h3><p>Create a workspace to set its name, icon and colour here.</p><button class="button primary" data-action="create-workspace">${icon("plus")} Create workspace</button>`;
    else if(section==="workspace")body=`<form data-action="workspace-settings-form" class="form-grid"><label>Workspace name<input name="name" required value="${this.escape(model.workspace.name)}"></label><div class="field-group"><span class="field-label">Icon</span><button type="button" class="button secondary icon-field" data-action="icon-picker" data-kind="workspace" data-id="${this.attr(model.workspace.id)}" aria-label="Change workspace icon (current: ${this.attr(this.iconLabel(model.workspace.icon))})"><span class="workspace-icon" style="background:${this.cssColor(model.workspace.color)}">${this.workspaceIcon(model.workspace)}</span> Change icon</button></div><label>Color<input type="color" name="color" value="${this.escape(model.workspace.color)}"></label><label class="full">Description<textarea name="description">${this.escape(model.workspace.description||"")}</textarea></label><button class="button primary">Save workspace</button></form><h3 class="section-break">All workspaces</h3><div class="manager-list">${model.workspaces.map(w=>`<div class="manager-row"><span><strong>${this.escape(w.name)}</strong><small>${w.boards.length} boards${w.archived?" · Archived":""}</small></span><button data-action="archive-workspace" data-id="${this.attr(w.id)}" data-archived="${w.archived?"0":"1"}">${w.archived?"Restore":"Archive"}</button><button class="danger" data-action="request-delete-workspace" data-id="${this.attr(w.id)}">Delete</button></div>`).join("")}</div><button class="button secondary" data-action="create-workspace">${icon("plus")} Create workspace</button>`;
    if(section==="members")body=`<p>This device keeps a contact directory for record ownership. Adding a contact does not send an invitation or grant remote access.</p><div class="manager-list">${model.members.map(m=>`<div class="manager-row"><span><strong>${this.escape(m.name)}</strong><small>${this.escape(m.email||m.status)} · ${this.escape(m.role)}</small></span>${m.role!=="Owner"?`<button class="danger" data-action="remove-member" data-id="${this.attr(m.id)}">Remove</button>`:"<small>Current account</small>"}</div>`).join("")}</div><button class="button primary" data-action="invite">${icon("plus")} Add local contact</button>`;
    if(section==="permissions")body=`<div class="notice"><strong>Local account access</strong><p>The signed-in account manages all records on this device. Contact roles are descriptive; this build has no server-enforced multi-user permissions.</p></div><h3>Current access</h3><p>Read and edit records, manage boards and workspaces, import and export data.</p>`;
    if(section==="account"||section==="profile")body=`<div class="account-card"><span class="profile large">${this.escape(model.profile.initials)}</span><div><h3>${this.escape(model.profile.name)}</h3><p>${this.escape(model.profile.email||"No email added")}</p></div></div><button class="button secondary" data-action="profile-settings">Edit profile and start screen</button><h3 class="section-break">Session</h3><p>Your board data stays on this browser when you sign out.</p><button class="button secondary" data-action="lock-session">Lock workspace</button><button class="button secondary" data-action="request-logout">Sign out</button>`;
    if(section==="accounts")body=this.accountsPanel.sectionHtml(model);
    if(section==="api-tokens")body=`<h3>API Tokens moved to Developer</h3><p>Create and manage tokens, explore the API and look up board and column IDs in the Developer Center, also under your profile menu.</p><button class="button primary" data-action="developer" data-section="tokens">Open Developer</button>`;
    if(section==="notifications")body=`<h3>Activity inbox</h3><p>Notifications reflect changes made in this browser. There are no simulated assignments or mentions.</p>${toggle("muteActivity","Mute activity notifications","Keep board activity history without adding inbox entries")}<button class="button secondary" data-action="notifications">Open notification center</button>`;
    if(section==="data")body=`<h3>Keep a copy of your work</h3><p>Full JSON backups include all workspaces, records, columns, saved views, settings and local contacts.</p><button class="button primary" data-action="export-backup">${icon("export")} Export full backup</button><h3 class="section-break">Import records</h3><p>Preview CSV, JSON or pasted data, map columns, and review validation issues before adding records. For Excel, save the sheet as CSV first.</p><button class="button secondary" data-action="home-import">${icon("import")} Import data</button><h3 class="section-break">Storage</h3><p>Data is stored in this browser on this device. It is not synchronized to other users or computers.</p>`;
    if(section==="security")body=`<div class="notice"><strong>Local sign-in</strong><p>This project preserves its existing client-side sign-in. It is a local access screen, not server authentication or a security boundary for a shared deployment.</p></div><h3>Session protection</h3><p>Sessions lock after 30 minutes of inactivity. Repeated incorrect sign-in attempts pause access for 30 seconds.</p><button class="button secondary" data-action="lock-session">Lock workspace now</button>`;
    this.overlay(`<div class="settings-window"><nav class="settings-nav" aria-label="Settings sections"><div class="settings-brand"><span class="brand-mark">J</span><strong>Settings</strong></div>${sections.map(([id,label,ic])=>`<button data-action="settings-section" data-section="${id}" class="${id===section?"active":""}" aria-label="${label}">${icon(ic)}<span>${label}</span></button>`).join("")}</nav><section class="settings-content"><div class="modal-head"><h2>${sections.find(s=>s[0]===section)?.[1]||"Settings"}</h2>${this.closeButton()}</div><div class="settings-body">${model.permissions?.betaOpenEditing?`<p class="beta-indicator" role="note">${icon("people")}<span><strong>Beta collaboration enabled.</strong> Everyone signed in can edit every workspace and board during beta testing. Administration and integrations stay with JARC administrators.</span></p>`:""}${body}</div></section></div>`,"settings-overlay");
  }

  showInvite() { document.querySelector("#overlay-root").innerHTML = `<div class="overlay" data-action="close-overlay"><form class="modal small-modal" data-action="invite-form"><div class="modal-head"><div><div class="eyebrow">Local directory</div><h2>Add local contact</h2></div><button type="button" class="icon-button" data-action="close-overlay">${icon("close")}</button></div><div class="form-grid"><label class="full">Email address<input name="email" type="email" required placeholder="name@company.com"></label><label class="full">Role<select name="role"><option>Admin</option><option selected>Editor</option><option>Viewer</option></select></label></div><div class="modal-actions"><button type="button" class="button secondary" data-action="close-overlay">Cancel</button><button class="button primary">Add local contact</button></div></form></div>`; }
  showQuickChoice(title, options, action, id) { document.querySelector("#overlay-root").innerHTML = `<div class="overlay" data-action="close-overlay"><div class="modal small-modal"><div class="modal-head"><h2>${this.escape(title)}</h2><button class="icon-button" data-action="close-overlay">${icon("close")}</button></div><div class="choice-list">${options.map((value) => `<button data-action="${this.attr(action)}" data-id="${this.attr(id)}" data-value="${this.escape(value)}">${this.escape(value)}</button>`).join("")}</div></div></div>`; }
  // extra: optional buttons { action, label, state? } (one, or a list) between Cancel and the confirm button (PE-3: "Retry now",
  // "Review values"). state becomes data-state (the "kept" Review of MINOR-1).
  showConfirm(title, text, action, payload = "", confirmLabel = "Confirm", extra = null) { const extras = [].concat(extra || []); document.querySelector("#overlay-root").innerHTML = `<div class="overlay" data-action="close-overlay"><div class="modal confirm-modal"><div class="confirm-icon">!</div><h2>${this.escape(title)}</h2><p>${this.escape(text)}</p><div class="modal-actions"><button class="button secondary" data-action="close-overlay">Cancel</button>${extras.map((x) => `<button class="button secondary" data-action="${this.attr(x.action)}"${x.state ? ` data-state="${this.attr(x.state)}"` : ""}>${this.escape(x.label)}</button>`).join("")}<button class="button danger-button" data-action="${this.attr(action)}" data-payload="${this.attr(payload)}">${this.escape(confirmLabel)}</button></div></div></div>`; }
  // Change type refused (by the dry run or the conversion itself): why, with the server's whole-board counts by reason and
  // at most three masked examples. Only Close (and Learn more): there is no way to convert from here. Everything is
  // escaped; only numbers, known reason codes and the masked examples (StorageError.conversionDetails) reach this point.
  showConversionRefused({ column = "", target = "", details = {} } = {}) {
    const d = details || {}, n = (v) => Number(v || 0).toLocaleString(), to = target || "the new type", plural = (v, one, many) => `${n(v)} ${v === 1 ? one : many}`;
    const tooLarge = d.reason === "board_too_large";
    const lead = tooLarge ? "This board is too large to convert safely with the current converter. Your data has not been changed."
      : `This column can't be converted to ${to} because some existing values are incompatible or could lose information. Your data has not been changed.`;
    const why = {
      truncatedMulti: (v) => `${plural(v, "value has", "values have")} several entries and would keep only the first`,
      leadingZero: (v) => `${plural(v, "value starts", "values start")} with 0 and would lose ${v === 1 ? "its" : "their"} leading zero`,
      longNumber: (v) => `${plural(v, "value has", "values have")} more than 15 digits and would lose precision`,
      invalidDate: (v) => `${plural(v, "value isn't a valid date", "values aren't valid dates")}`,
      ambiguousDate: (v) => `${plural(v, "date could", "dates could")} be read two ways (day/month or month/day)`,
      tooManyOptions: (v) => `Too many different values to become labels (${n(v)} over the limit)`,
      peopleReferences: (v) => `${plural(v, "value refers", "values refer")} to people and would become plain names`
    };
    // The server counts every refused value in `incompatible`, with a known cause also in `lossy` (tooManyOptions is a
    // count of labels, not of values): the generic line covers only the values without a listed cause.
    const listed = Object.keys(why).filter((k) => k !== "tooManyOptions").reduce((sum, k) => sum + (d.lossy?.[k] || 0), 0), other = Math.max(0, (d.incompatible || 0) - listed);
    const rows = tooLarge ? [] : [...(other ? [`${plural(other, listed ? "other value can't" : "value can't", listed ? "other values can't" : "values can't")} be stored as ${to}`] : []),
      ...Object.keys(why).filter((k) => d.lossy?.[k] > 0).map((k) => why[k](d.lossy[k]))];
    const scope = Number.isFinite(d.total) && d.total !== null ? `Checked all ${plural(d.total, "record", "records")} on this board${Number.isFinite(d.populated) && d.populated !== null ? ` · ${plural(d.populated, "has a value", "have a value")}` : ""}${Number.isFinite(d.convertible) && d.convertible !== null && !tooLarge ? ` · ${n(d.convertible)} would convert` : ""}` : "";
    const examples = tooLarge ? [] : (Array.isArray(d.examples) ? d.examples : []).slice(0, 3);
    const help = tooLarge ? "Large boards will be converted by a background job in a later update. Until then you can add a new column of the type you need and fill it as you go."
      : "Correct or clear the values listed above, then try again. Or keep this column and add a new column of the type you need: the existing values stay exactly as they are.";
    const title = `${column ? `“${column}”` : "This column"} wasn't converted`;
    document.querySelector("#overlay-root").innerHTML = `<div class="overlay" data-action="close-overlay"><div class="modal confirm-modal conversion-refused" role="alertdialog" aria-modal="true" aria-labelledby="conversion-title" aria-describedby="conversion-lead"><div class="modal-head"><h2 id="conversion-title">${this.escape(title)}</h2><button type="button" class="icon-button" data-action="close-overlay" aria-label="Close">${icon("close")}</button></div><p id="conversion-lead" class="conversion-lead">${this.escape(lead)}</p>${scope ? `<p class="conversion-scope">${this.escape(scope)}</p>` : ""}${rows.length ? `<ul class="conversion-reasons" aria-label="Why it wasn't converted">${rows.map((r) => `<li>${this.escape(r)}</li>`).join("")}</ul>` : ""}${examples.length ? `<div class="conversion-examples"><h3>Examples <small>(masked)</small></h3><ul>${examples.map((e) => `<li><code>${this.escape(e)}</code></li>`).join("")}</ul></div>` : ""}<details class="conversion-help"><summary>Learn more</summary><p>${this.escape(help)}</p></details><div class="modal-actions"><button type="button" class="button primary" data-action="close-overlay" autofocus>Close</button></div></div></div>`; // autofocus: the overlay's focus handling (AppController.enhanceOverlay) puts focus on Close
  }
  // The dry run itself failed (offline, timeout, the board changed): nothing was changed; Retry checks again.
  showConversionCheckFailed({ column = "", target = "", text = "", key = "", type = "", retry = true } = {}) {
    document.querySelector("#overlay-root").innerHTML = `<div class="overlay" data-action="close-overlay"><div class="modal confirm-modal conversion-check-failed" role="alertdialog" aria-modal="true" aria-labelledby="conversion-title"><div class="modal-head"><h2 id="conversion-title">${this.escape(`${column ? `“${column}”` : "The column"} wasn't changed to ${target || "the new type"}`)}</h2><button type="button" class="icon-button" data-action="close-overlay" aria-label="Close">${icon("close")}</button></div><p>${this.escape(text)} Your data has not been changed.</p><div class="modal-actions"><button type="button" class="button secondary" data-action="close-overlay">Close</button>${retry ? `<button type="button" class="button primary" data-action="choose-new-type" data-key="${this.attr(key)}" data-type="${this.attr(type)}">Try again</button>` : ""}</div></div></div>`;
  }
  showMessage(title, text) { document.querySelector("#overlay-root").innerHTML = `<div class="overlay" data-action="close-overlay"><div class="modal confirm-modal"><div class="modal-head"><h2>${this.escape(title)}</h2><button class="icon-button" data-action="close-overlay">${icon("close")}</button></div><p>${this.escape(text).replaceAll("\n","<br>")}</p><div class="modal-actions"><button class="button primary" data-action="close-overlay">Done</button></div></div></div>`; }
  showGlobalSearch() { document.querySelector("#overlay-root").innerHTML = `<div class="overlay" data-action="close-overlay"><form class="modal small-modal" data-action="global-search-form"><div class="modal-head"><div><div class="eyebrow">Every workspace</div><h2>Search all boards</h2></div><button type="button" class="icon-button" data-action="close-overlay">${icon("close")}</button></div><div class="form-grid"><label class="full">Search term <input name="term" required autofocus placeholder="Serial, invoice, or note"></label></div><div class="modal-actions"><button type="button" class="button secondary" data-action="close-overlay">Cancel</button><button class="button primary">Search</button></div></form></div>`; }
  showGroupManager(model) { document.querySelector("#overlay-root").innerHTML = `<div class="overlay" data-action="close-overlay"><div class="modal small-modal"><div class="modal-head"><div><div class="eyebrow">Board structure</div><h2>Manage groups</h2></div><button class="icon-button" data-action="close-overlay">${icon("close")}</button></div><div class="manager-list">${model.board.groups.map((group) => `<div class="manager-row"><input data-role="group-name" data-old="${this.escape(group)}" value="${this.escape(group)}"><button data-action="save-group" data-old="${this.escape(group)}">Save</button><button class="danger" data-action="request-delete-group" data-group="${this.escape(group)}" ${model.board.groups.length === 1 ? "disabled" : ""}>Delete</button></div>`).join("")}</div><form class="inline-form" data-action="add-group-form"><input name="name" required placeholder="New group name"><button class="button primary">Add group</button></form></div></div>`; }
  showColumnManager(model) { document.querySelector("#overlay-root").innerHTML = `<div class="overlay" data-action="close-overlay"><div class="modal column-modal"><div class="modal-head"><div><div class="eyebrow">Board schema</div><h2>Columns</h2><p>Each board owns its column types, labels, order, and connection keys.</p></div><button type="button" class="icon-button" data-action="close-overlay">${icon("close")}</button></div>${(()=>{const hidden=model.board.columns.filter(c=>!model.columnShown(c));return hidden.length?`<section class="hidden-columns" aria-label="Hidden columns"><div class="hidden-columns-head"><h3>Hidden columns <small>${hidden.length}</small></h3>${hidden.length>1?`<button type="button" class="button ghost" data-action="show-all-columns">Show all</button>`:""}</div>${hidden.map(c=>`<div class="hidden-column-row"><span>${icon(columnTypeIcons[c.type]||"text")}<strong>${this.escape(c.label)}</strong><small>${this.escape(model.columnType(c.type)?.label||c.type)}</small></span><button type="button" class="button secondary" data-action="show-column" data-key="${this.attr(c.key)}">Show</button></div>`).join("")}</section>`:"";})()}${model.serverBacked&&!model.recordIdShown?`<section class="hidden-columns" aria-label="Hidden system column"><div class="hidden-column-row"><span>${icon("lock")}<strong>Record ID</strong><small>System · hidden for you</small></span><button type="button" class="button secondary" data-action="record-id-visibility" data-show="1">Show</button></div></section>`:""}<div class="column-manager-list">${model.board.columns.map((column,index)=>`<button data-action="column-editor" data-key="${this.attr(column.key)}"><span class="column-type-icon">${index+1}</span><span><strong>${this.escape(column.label)}</strong><small>${this.escape(model.columnType(column.type)?.label||column.type)} · ${column.visible!==false?"Visible":"Hidden"}</small></span><b>${icon("chevron")}</b></button>`).join("")}</div><div class="modal-actions"><button class="button primary" data-action="add-column">+ Add column</button></div></div></div>`; }
  // Categorized column-type chooser. mode "add" leads to the name step; mode "change" converts an existing column.
  showAddColumn(model) { this.showColumnChooser(model,{mode:"add"}); }
  showColumnChooser(model,{mode="add",key=""}={}) {
    const column=mode==="change"?model.board.columns.find(c=>c.key===key):null;
    // Files, Connect and Mirror are added, never converted to; Connect/Mirror need the server, Mirror a Connect column.
    const types=model.columnTypes.filter(t=>t.type==="files"?(mode!=="change"&&model.filesAvailable()):["connect","mirror"].includes(t.type)?(mode!=="change"&&model.relationsAvailable&&(t.type==="connect"||(model.mirrorConfigAvailable===true&&model.board.columns.some((c)=>c.type==="connect")))):true); // D-35-1: no Mirror in R7
    const categories=[...new Set(types.map(t=>t.category))];
    const option=(t)=>{const current=column?.type===t.type;return `<button type="button" class="chooser-option ${current?"is-current":""}" data-action="${mode==="change"?"choose-new-type":"choose-column-type"}" data-type="${this.attr(t.type)}" data-key="${this.escape(key)}" data-search="${this.escape((t.label+" "+t.description+" "+t.category).toLowerCase())}" ${current?'disabled aria-current="true"':""}><span class="chooser-icon">${icon(columnTypeIcons[t.type]||"text")}</span><span><strong>${t.label}${current?" <em>Current</em>":""}</strong><small>${t.description}</small></span></button>`;};
    this.overlay(`<div class="modal column-chooser"><div class="modal-head"><div><div class="eyebrow">${column?this.escape(column.label):this.escape(model.board.name)}</div><h2>${column?"Change column type":"Add column"}</h2></div>${this.closeButton()}</div><label class="chooser-search">${icon("search")}<input data-action="column-type-search" placeholder="Search column types" aria-label="Search column types" autocomplete="off" autofocus></label><div class="chooser-groups">${categories.map(cat=>`<section class="chooser-group"><h3>${cat}</h3><div class="chooser-grid">${types.filter(t=>t.category===cat).map(option).join("")}</div></section>`).join("")}<p class="chooser-empty" hidden>No column types match your search.</p></div>${column?`<p class="chooser-note">Values that don't fit the new type are only cleared after you confirm. Undo is available afterwards.</p>`:""}</div>`);
  }
  // A new Connect column: the board it links to (boards this person can open) and one or several links per record. A new
  // Mirror column: which Connect column, which column of the linked board, and how to show several values.
  static MIRROR_SHOWS=[["list","Each linked value"],["count","How many"],["sum","Sum"],["avg","Average"],["min","Lowest"],["max","Highest"],["earliest","Earliest date"],["latest","Latest date"]];
  relationFields(model,type){
    if(type==="connect"){const boards=model.linkableBoards;return `<label class="full">Link to board<select name="linkBoard" required>${boards.map((b)=>`<option value="${this.attr(b.id)}">${this.escape(b.workspace)} / ${this.escape(b.name)}</option>`).join("")}</select><small>Records stay on their own board; this column holds links to them.</small></label><label class="checkbox-label full"><input type="checkbox" name="multiple" checked> Allow several linked records</label>`;}
    if(type!=="mirror")return "";
    const boards=new Map(model.linkableBoards.map((b)=>[b.id,b])),pairs=model.board.columns.filter((c)=>c.type==="connect").flatMap((c)=>(boards.get(c.link?.boardId)?.columns||[]).filter((s)=>!["connect","mirror","files"].includes(s.type)).map((s)=>[`${c.key}|${s.key}`,`${c.label} → ${s.label}`]));
    return `<label class="full">Show<select name="mirrorPair" required>${pairs.map(([v,t])=>`<option value="${this.attr(v)}">${this.escape(t)}</option>`).join("")}</select><small>A linked board's column, through one of this board's Connect columns. Read-only here; edit it on its own board.</small></label><label class="full">With several linked records<select name="mirrorShow">${AppView.MIRROR_SHOWS.map(([v,t])=>`<option value="${v}">${t}</option>`).join("")}</select></label>`;
  }
  // Why a Connect / Mirror value is incomplete (the server's partial reasons, services/related-service.js LIMITS).
  static PARTIAL_REASONS={"cell-limit":"Only the first 100 linked records are included","linked-limit":"Too many linked records on screen: some are not included","target-boards":"Links to more than 10 boards: some are not included","time-budget":"This took too long: some linked records are not included","mirror-limit":"Too many Mirror columns: this one isn't worked out","rows":"Too many rows at once: scroll to load the rest","payload-limit":"Too much linked data in this row to show here",other:"Some linked records are not included"};
  // D-35-2 Mirror states (relatedAccess): the cell / drawer text.
  static MIRROR_STATE_TEXT={"mirror-off":"Mirror columns are switched off","mirror-out-of-scope":"Mirror columns aren't available for this board yet"};
  // Connect cell: the linked records' names (asked for in the background); Mirror cell: the linked board's values.
  // drawer: the record drawer's copy — linked records are buttons that open the linked-record drawer, and states are spelled out.
  relationDisplay(row,column,model,{drawer=false}={}){
    const access=model.accessState?model.accessState(column.key):model.relatedAccess(column.key);
    // S0-B (X2): a lock only, never a count (a count of links is a disclosure too).
    // Owner decision 2026-12-04 (supersedes the Connect-on "Linked board unavailable" of 2026-12-01 and the Connect-off "You can't open
    // the linked board"): "Restricted", Connect on or off, the same for a board this person can't open and a deleted board they aren't
    // authorized for (the server reports both as restricted), whatever was loaded.
    if(access==="restricted")return `<span class="cell-empty relation-locked" title="Restricted" aria-label="Restricted">${icon("lock")}${drawer?'<span class="relation-locked-text">Restricted</span>':""}</span>`;
    // C3.0-a: the linked board was deleted — empty (the server leaves the cells out), no chips; the column's settings explain why.
    if(access==="broken")return `<span class="cell-empty relation-broken" title="Linked board was deleted" aria-label="Linked board was deleted">${icon("link")}${drawer?'<span class="relation-broken-text">Linked board was deleted</span>':""}</span>`;
    if(access==="connect-broken")return `<span class="cell-empty relation-broken" title="Its Connect column's linked board was deleted" aria-label="Its Connect column's linked board was deleted">—${drawer?'<span class="relation-broken-text">Linked board was deleted</span>':""}</span>`;
    // D-35-2: Mirror columns switched off, or not available for this board (JARC_MIRROR_COLUMNS). Fixed texts: no board, column, scope
    // or workspace is named (restricted readers never get here: they keep the lock above).
    if(access==="mirror-off"||access==="mirror-out-of-scope"){const t=AppView.MIRROR_STATE_TEXT[access];return `<span class="cell-empty relation-mirror-state" title="${t}" aria-label="${t}">—${drawer?`<span class="relation-mirror-state-text">${t}</span>`:""}</span>`;}
    // An AUTHORIZED reader's availability problem on a Connect column (relations unavailable on the server): "Linked board unavailable"
    // is kept for this case only (owner decision 2026-12-04); a restricted column never reaches this line (accessState above).
    if(access==="unavailable"&&column.type==="connect")return `<span class="cell-empty relation-unavailable" title="Linked board unavailable" aria-label="Linked board unavailable">—${drawer?'<span class="relation-locked-text">Linked board unavailable</span>':""}</span>`;
    if(access==="unavailable")return `<span class="cell-empty" title="This mirror can't be shown (it points at a linked or mirrored column, or one that was removed)">—</span>`;
    // S0-B: the server stopped at one of its bounds for this cell: say so, never show a cut list / count / sum as complete.
    const partial=()=>{const why=model.relatedPartial?.(row,column.key);return why?`<span class="relation-partial" title="${this.attr(AppView.PARTIAL_REASONS[why]||AppView.PARTIAL_REASONS.other)}" aria-label="Partial: ${this.attr(AppView.PARTIAL_REASONS[why]||AppView.PARTIAL_REASONS.other)}">partial</span>`:"";};
    if(column.type==="connect"){
      const ids=model.valueList(row[column.key]);if(!ids.length)return `<span class="cell-empty" data-hint="Link">${icon("link")}</span>`;
      model.relatedFor(row);
      // Once the server has answered for this row, a linked ID without a name is a record that no longer exists: no chip for it
      // (the next save drops it, droppedLinks). Archived linked records are struck through. Names only, never IDs.
      const known=model.relatedKnown?.(row,column.key),links=ids.map((id)=>({id,hit:model.linkedName(id)})).filter((l)=>l.hit||!known);
      if(!links.length)return `<span class="cell-empty" data-hint="Link">${icon("link")}</span>${partial()}`;
      const names=links.map((l)=>l.hit?.name||"…"),chip=(l)=>{const name=l.hit?.name||"…",archived=l.hit?.archived===true,cls=`pill link-chip${archived?" link-chip--archived":""}`,title=archived?`${name} (archived)`:name;
        return drawer&&l.hit?`<button type="button" class="${cls}" data-tone="${this.tone(name)}" data-action="open-linked-record" data-link="${this.attr(l.id)}" data-board="${this.attr(column.link?.boardId||"")}" title="${this.attr(title)}">${this.escape(name)}</button>`:`<span class="${cls}" data-tone="${this.tone(name)}" title="${this.attr(title)}">${this.escape(name)}</span>`;};
      const shown=drawer?links:links.slice(0,3);
      return `<span class="chip-list relation-chips${drawer?" is-drawer":""}" title="${this.attr(names.join(", "))}">${shown.map(chip).join("")}${links.length>shown.length?`<span class="chip-more">+${links.length-shown.length}</span>`:""}</span>${partial()}`;
    }
    const values=model.relatedFor(row);if(values===undefined)return `<span class="cell-empty relation-loading" aria-label="Loading">…</span>`;
    const v=values[column.key];if(v===null||v===undefined||(Array.isArray(v)&&!v.length))return `<span class="cell-empty"></span>${partial()}`;
    // Display cap (presentation only): "+N more" counts authorized items only; just shortened items → a neutral "more…".
    const cut=model.connectOn?model.relatedListTruncated?.(row,column.key):null,more=cut?Math.max(0,(Number(cut.total)||0)-(Number(cut.shown)||0)):0;
    const moreMark=cut?`<span class="relation-more" title="Shortened for display. Open the linked records to see everything.">${more?`+${more} more`:"more…"}</span>`:"";
    if(Array.isArray(v)){const shown=v.map((x)=>model.isUserRef?.(x)?model.personName(x):x);return `<span class="cell-text relation-mirror" title="${this.attr(shown.join(", "))}">${this.escape(shown.join(", "))}</span>${moreMark}${partial()}`;}
    // A count Mirror names both counts (owner requirement): non-empty values of the source column vs linked records.
    const counts=model.connectOn?model.relatedCounts?.(row,column.key):null,countTitle=counts?`Non-empty values: ${Number(counts.nonEmptyValues)||0} · Linked records: ${Number(counts.linkedRecords)||0}`:"";
    return `<span class="cell-number relation-mirror"${countTitle?` title="${this.attr(countTitle)}" aria-label="${this.attr(countTitle)}"`:""}>${this.escape(typeof v==="number"?this.number(String(Math.round(v*100)/100)):String(v))}</span>${partial()}`;
  }
  // Pick linked records: search the linked board by name; chosen records listed first. Saving replaces the cell's links.
  // Keyboard: ↓ / ↑ move between the search box and the records, Space ticks, Enter saves, Esc closes (AppController.connectKey).
  // A chosen link that can't be shown (deleted, or on a record this person can't read) is a locked "Unavailable record": no name,
  // no ID. Archived records are struck through and can be removed but never newly picked. At most 100 links per cell.
  showConnectPicker(model,draft){
    this.overlay(`<form class="modal connect-picker" data-action="connect-picker-form" aria-label="Linked records"><div class="modal-head"><div><div class="eyebrow">${this.escape(draft.label)}</div><h2>Linked records</h2></div>${this.closeButton()}</div>
      <label class="chooser-search">${icon("search")}<input data-action="connect-search" value="${this.attr(draft.query||"")}" placeholder="Search ${this.attr(draft.boardName||"the linked board")} by name" aria-label="Search linked board" autocomplete="off" autofocus></label>
      <div class="connect-picker-body">${this.connectPickerBody(model,draft)}</div>
      <div class="modal-actions"><button type="button" class="button secondary" data-action="close-overlay">Cancel</button><button class="button primary" type="submit" data-action="connect-save">Save links</button></div></form>`);
  }
  static CONNECT_MAX=100;
  connectPickerBody(model,draft){
    const full=(draft.multiple&&draft.ids.length>=AppView.CONNECT_MAX)||draft.boardArchived===true;
    const chosen=draft.ids.map((id,i)=>{const hit=draft.names.has(id)?{name:draft.names.get(id),archived:false}:model.linkedName(id);
      if(!hit)return `<label class="relation-option is-chosen link-chip--restricted" title="This record can't be shown: it was deleted, or you can't open it"><input type="checkbox" data-action="connect-toggle" data-slot="${i}" checked aria-label="Unavailable record"> ${icon("lock")} <span>Unavailable record</span></label>`;
      return `<label class="relation-option is-chosen${hit.archived?" link-chip--archived":""}"><input type="checkbox" data-action="connect-toggle" data-link="${this.attr(id)}" checked> <span>${this.escape(hit.name||"Untitled")}</span>${hit.archived?'<small class="field-note">Archived</small>':""}</label>`;}).join("");
    const results=(draft.results||[]).filter((r)=>!draft.ids.includes(r.id)&&!r.archived).map((r)=>`<label class="relation-option${full?" is-disabled":""}"><input type="checkbox" data-action="connect-toggle" data-link="${this.attr(r.id)}" ${full?"disabled":""}> <span>${this.escape(r.name||"Untitled")}</span></label>`).join("");
    const shown=(draft.results||[]).length,why=draft.partial?(AppView.PARTIAL_REASONS[draft.partial]||AppView.PARTIAL_REASONS.other):"";
    return `${why?`<p class="field-note relation-notice" role="note">${icon("info")} ${this.escape(why)}: some linked records may not be listed here.</p>`:""}
      <div class="relation-list" role="group" aria-label="Linked records">${chosen||'<p class="menu-note">Nothing linked yet.</p>'}</div>
      <div class="relation-list relation-results" role="group" aria-label="Records you can link">${draft.loading&&!shown?'<p class="menu-note">Searching…</p>':draft.error?`<p class="field-error" role="alert">${this.escape(draft.error)}</p>`:results||'<p class="menu-note">No other records match.</p>'}${draft.next&&!draft.error?`<button type="button" class="button ghost small relation-more" data-action="connect-more" ${draft.loading?"disabled":""}>${draft.loading?"Loading…":"Load more"}</button>`:""}</div>
      <p class="menu-note relation-count" aria-live="polite">${draft.error?"":`${shown} record${shown===1?"":"s"} of ${this.escape(draft.boardName||"the linked board")} shown${draft.next?" · more available":""}`}</p>
      ${draft.boardArchived?'<p class="field-note relation-notice relation-archived" role="status">The linked board is archived: existing links stay, new ones can\'t be added.</p>':full?`<p class="field-note relation-notice relation-limit" role="status">A cell can hold at most ${AppView.CONNECT_MAX} links. Remove one to link another.</p>`:""}
      <p class="menu-note">${draft.multiple?"Several records can be linked.":"One record can be linked; choosing another replaces it."} Archived records can't be linked. Nothing is copied: the records stay on their own board.</p>`;
  }
  // Backlinks panel ("Linked from", C3.1-5): records on boards this person can open that link here, grouped by board. Hidden boards
  // are left out by the server (no count, no marker). Names only.
  backlinksPanel(out){
    const groups=new Map();for(const it of out.items||[]){const k=String(it.boardId);if(!groups.has(k))groups.set(k,{name:it.boardName,items:[]});groups.get(k).items.push(it);}
    const body=[...groups.entries()].map(([boardId,g])=>`<div class="backlinks-group"><span class="drawer-field-label">${this.escape(g.name||"Board")}</span><span class="chip-list relation-chips is-drawer">${g.items.map((it)=>`<button type="button" class="pill link-chip${it.archived?" link-chip--archived":""}" data-tone="${this.tone(it.name||"")}" data-action="open-linked-record" data-link="${this.attr(it.recordId)}" data-board="${this.attr(boardId)}" title="${this.attr(`${it.name||"Untitled"}${it.columnLabel?` · ${it.columnLabel}`:""}${it.archived?" (archived)":""}`)}">${this.escape(it.name||"Untitled")}</button>`).join("")}</span></div>`).join("");
    return `<section class="drawer-backlinks full" aria-labelledby="drawer-backlinks-title"><h3 id="drawer-backlinks-title" class="drawer-field-label">Linked from</h3>${body||'<p class="menu-note">No links from boards you can open.</p>'}${out.partial?'<p class="field-note">Showing the first 200.</p>':""}</section>`;
  }
  // Linked-record drawer (from a linked record in the record drawer): the linked record read-only, as the server returns it for
  // this person (403 / 404 → "Unavailable record"). Back returns to the record it came from.
  showLinkedRecord(model,{state,record=null,board=null,back=null}){
    const title=state==="ready"?this.escape(String(record.values?.serial??"")||"Untitled"):state==="loading"?"Loading…":"Unavailable record";
    const head=`<div class="modal-head"><div><div class="eyebrow">${icon("link")} Linked record${board?` · ${this.escape(board.name)}`:""}</div><h2>${title}</h2></div>${this.closeButton()}</div>`;
    let body;
    if(state==="loading")body='<p class="menu-note">Loading the linked record…</p>';
    else if(state!=="ready")body=`<p class="menu-note linked-unavailable">This record can't be shown: it was deleted, or you can't open its board.</p>`;
    else{
      const cols=(board?.columns||[]).filter((c)=>c.key!=="serial"&&!["connect","mirror","files"].includes(c.type)&&c.visible!==false);
      const text=(c)=>{const v=record.values?.[c.key];if(v===null||v===undefined||v==="")return "";if(Array.isArray(v))return v.map((x)=>model.isUserRef?.(x)?model.personName(x):String(x)).join(", ");if(typeof v==="boolean")return v?"Yes":"No";return model.isUserRef?.(v)?model.personName(v):String(v);};
      body=`${record.archived?'<p class="field-note linked-archived">Archived</p>':""}<dl class="linked-fields">${cols.map((c)=>`<div><dt>${this.escape(c.label)}</dt><dd>${this.escape(text(c))||'<span class="cell-empty">—</span>'}</dd></div>`).join("")||'<p class="menu-note">No other fields.</p>'}</dl>`;
    }
    this.overlay(`<section class="modal linked-record-drawer" role="dialog" aria-modal="true" aria-label="Linked record">${head}<div class="linked-record-body">${body}</div><div class="modal-actions">${back?`<button type="button" class="button secondary" data-action="linked-record-back" data-id="${this.attr(back)}">Back</button>`:""}${state==="ready"&&board?`<button type="button" class="button primary" data-action="open-linked-board" data-board="${this.attr(board.id)}">Open ${this.escape(board.name)}</button>`:""}</div></section>`);
  }
  // insertAfter: the column it goes next to (Add column to the right); otherwise it is added at the end.
  showColumnNameStep(model,type,{insertAfter=""}={}) {
    const meta=model.columnType(type), optionable=["status","dropdown","priority"].includes(type), defaults=model.newColumnOptions(type);
    this.overlay(`<form class="modal column-chooser column-name-step" data-action="create-column-form"><div class="modal-head"><div><div class="eyebrow">${icon(columnTypeIcons[type]||"text")} ${meta.label} column</div><h2>Name your column</h2></div>${this.closeButton()}</div><input type="hidden" name="type" value="${this.attr(type)}"><input type="hidden" name="insertAfter" value="${this.attr(insertAfter)}"><div class="form-grid"><label class="full">Column name<input name="label" required maxlength="50" value="${this.escape(model.uniqueColumnLabel(meta.label))}" autofocus></label>${optionable?`<label class="full">Options<input name="options" value="${this.escape(defaults.join(", "))}" placeholder="${type==="dropdown"?"e.g. North, South, East":"Option one, Option two"}"><small>Separate options with commas. You can edit them later from the column menu.</small></label>`:""}${this.relationFields(model,type)}${type==="dropdown"?`<label class="checkbox-label full"><input type="checkbox" name="multiple"> Allow several values per record</label>`:""}</div><div class="modal-actions"><button type="button" class="button secondary" data-action="add-column" ${insertAfter?`data-insert-after="${this.attr(insertAfter)}"`:""}>${icon("left")} Back</button><span class="modal-spacer"></span><button class="button primary">Create column</button></div></form>`);
  }
  // ---- Record ID: the system column at the end of every shared board (BoardModel.recordIdShown). Read-only: it shows the record's
  // permanent ID with a copy button, or "Saving…" until a new record has one.
  recordIdHeader(model){const key=BoardModel.RECORD_ID,sorted=model.sortKey===key&&!model.manualSort;return `<th data-system-column="record-id" class="record-id-col" ${sorted?`aria-sort="${model.sortDirection==="asc"?"ascending":"descending"}"`:""}><div class="column-header"><span class="column-type-glyph" title="System column" aria-hidden="true">${icon("lock")}</span><span class="column-label" title="Each record's permanent ID, set by JARC. It is the same for everyone and never changes. Not the same as an imported Item ID column.">Record ID</span>${sorted?`<span class="column-indicator" title="Sorted ${model.sortDirection==="asc"?"ascending":"descending"}">${icon(model.sortDirection==="asc"?"arrowUp":"arrowDown")}</span>`:""}<button class="column-menu-button" data-action="record-id-menu" aria-haspopup="menu" aria-label="Column options for Record ID">${icon("more")}</button></div></th>`;}
  recordIdCell(row,model){const id=model.recordIdOf(row);return `<td class="record-id-cell" data-system-column="record-id">${id?`<span class="record-id-value"><code>${id}</code><button type="button" class="record-id-copy" data-action="copy-record-id" data-id="${this.attr(row.id)}" aria-label="Copy Record ID ${id}">${icon("copy")}</button></span>`:`<span class="record-id-pending">Saving…</span>`}</td>`;}
  showRecordIdMenu(model){const key=BoardModel.RECORD_ID,sortedHere=model.sortKey===key&&!model.manualSort,active=(dir)=>sortedHere&&model.sortDirection===dir?'<small class="menu-reason">Active</small>':"";document.querySelector("#overlay-root").innerHTML=`<div class="popover column-menu-popover record-id-menu" role="menu" aria-label="Record ID column"><div class="popover-title"><strong>Record ID</strong><small>System · read-only</small></div><p class="popover-copy">Each record's permanent ID. It never changes, and it is what the API's records endpoint takes.</p><div class="menu-section-label" role="presentation">View</div><button role="menuitem" data-action="sort-column" data-key="${key}" data-direction="asc">${icon("arrowUp")} Sort ascending${active("asc")}</button><button role="menuitem" data-action="sort-column" data-key="${key}" data-direction="desc">${icon("arrowDown")} Sort descending${active("desc")}</button>${sortedHere?`<button role="menuitem" data-action="sort-column" data-key="">${icon("close")} Clear sort</button>`:""}<button role="menuitem" data-action="record-id-visibility" data-show="0">${icon("hide")} Hide for me</button></div>`;}
  // The header menu (ColumnMenu.js: scope groups and today's permissions); the older flat menu when that file isn't loaded.
  showColumnMenu(model,key) {
    if(this.columnMenu){const html=this.columnMenu.html(model,key);if(html)document.querySelector("#overlay-root").innerHTML=html;return;}
    this.showLegacyColumnMenu(model,key);
  }
  // A page of the open menu (Change type, or back to the menu), drawn inside the same popover so it stays where it is.
  showColumnMenuPage(model,key,page){
    const panel=document.querySelector("#overlay-root .column-menu-popover");if(!panel||!this.columnMenu){this.showColumnMenu(model,key);return;}
    const tmp=document.createElement("div");tmp.innerHTML=page==="type"?`<div>${this.columnMenu.typePage(model,key)}</div>`:this.columnMenu.html(model,key);
    panel.innerHTML=tmp.firstElementChild.innerHTML;panel.dataset.page=page;
    const anchor=document.querySelector(`.editable-table thead th[data-column-key="${CSS.escape(key)}"] .column-menu-button`);
    if(anchor&&window.Popover?.position&&!matchMedia("(max-width: 640px)").matches)Popover.position(panel,anchor,{placement:"bottom-start"});
    else{const r=panel.getBoundingClientRect();if(r.bottom>innerHeight-8)panel.style.top=Math.max(8,innerHeight-panel.offsetHeight-12)+"px";}
    panel.querySelector(page==="type"?".column-type-target,.column-menu-back":'[data-action="change-column-type"]')?.focus();
  }
  showLegacyColumnMenu(model,key) {
    const c=model.board.columns.find(item=>item.key===key); if(!c)return;
    const primary=c.key==="serial", optionable=["status","dropdown","priority"].includes(c.type), reason=(text)=>`<small class="menu-reason">${text}</small>`;
    const index=model.board.columns.indexOf(c), sortedHere=model.sortKey===c.key&&!model.manualSort, filteredHere=model.isColumnFiltered?model.isColumnFiltered(c.key):model.columnFilter?.key===c.key, firstMovable=index<=1, lastColumn=index===model.board.columns.length-1;
    const item=(action,ic,label,extra="")=>`<button role="menuitem" data-action="${action}" data-key="${this.attr(c.key)}" ${extra}>${icon(ic)} ${label}</button>`, section=(title)=>`<div class="menu-section-label" role="presentation">${title}</div>`;
    document.querySelector("#overlay-root").innerHTML=`<div class="popover column-menu-popover" role="menu" aria-label="${this.attr(c.label)} column"><div class="popover-title"><strong>${this.escape(c.label)}</strong><small>${this.escape(model.columnType(c.type)?.label||c.type)}${primary?" · Primary":""}</small></div>${section("Column")}${item("rename-column","edit","Name and description")}${optionable?item("edit-column-options","list","Edit labels"):""}${c.type==="dropdown"?item("toggle-column-multiple","list",c.multiple?"Allow one value only":"Allow several values"):""}${c.type==="group"?`<button role="menuitem" data-action="manage-groups">${icon("group")} Manage groups</button>`:""}${primary||c.type==="files"?"":item("change-column-type","swap","Change type")}${item("column-width","columns","Column width…")}${primary?"":item("duplicate-column","copy","Duplicate column")}${item("column-editor","settings","More settings")}${this.apiTokensPanel?.visible()?`${section("API")}${item("apitok-copy-column","copy","Copy Column ID")}${item("apitok-column-info","info","API Information")}`:""}${section("View")}${item("sort-column","arrowUp",`Sort ascending${sortedHere&&model.sortDirection==="asc"?reason("Active"):""}`,'data-direction="asc"')}${item("sort-column","arrowDown",`Sort descending${sortedHere&&model.sortDirection==="desc"?reason("Active"):""}`,'data-direction="desc"')}${sortedHere?`<button role="menuitem" data-action="clear-sort">${icon("close")} Clear sort</button>`:""}${c.type==="files"?"":item("filter-column","filter",`Filter…${filteredHere?reason("Active"):""}`)}${filteredHere?`<button role="menuitem" data-action="clear-column-filter" data-key="${this.attr(c.key)}">${icon("close")} Clear filter</button>`:""}${item("hide-column","hide",`Hide column${primary?reason("Always shown"):""}`,primary?"disabled":"")}${primary?"":`${section("Arrange")}${item("move-column-menu","left","Move left",`data-direction="left" ${firstMovable?"disabled":""}`)}${item("move-column-menu","right","Move right",`data-direction="right" ${lastColumn?"disabled":""}`)}`}<div class="menu-separator" role="separator"></div><button role="menuitem" class="danger" data-action="request-delete-column" data-key="${this.attr(c.key)}" ${primary?"disabled":""}>${icon("trash")} Delete column${primary?reason("Required"):""}</button></div>`;
  }
  // The column's description (or default guidance for its type), from the header's ⓘ button.
  showColumnInfo(model,key){const c=model.board.columns.find(item=>item.key===key);if(!c)return;document.querySelector("#overlay-root").innerHTML=`<div class="popover column-info-popover" role="dialog" aria-label="About ${this.attr(c.label)}"><div class="popover-title"><strong>${this.escape(c.label)}</strong><small>${this.escape(model.columnType(c.type)?.label||c.type)} column</small></div><p class="popover-copy">${this.escape(this.columnGuidance(c))}</p>${c.description?"":'<p class="popover-copy muted-copy">No description yet.</p>'}<div class="popover-footer"><button data-action="rename-column" data-key="${this.attr(c.key)}">${icon("edit")} ${c.description?"Edit description":"Add a description"}</button></div></div>`;}
  // ---- Files columns: thumbnails in the cell; a panel to add, preview, download and remove files.
  fileSize(bytes){const n=Number(bytes)||0;return n<1024?`${n} B`:n<1048576?`${Math.round(n/1024)} KB`:`${(n/1048576).toFixed(n<10485760?1:0)} MB`;}
  // The label of a file's type. Uploads are PDF/JPEG/PNG/WebP; files carried over from monday.com can also be HEIC or CSV.
  fileKind(type,name=""){const known={"application/pdf":"PDF","image/png":"PNG","image/webp":"WebP","image/jpeg":"JPEG","image/heic":"HEIC","image/heif":"HEIF","text/csv":"CSV","image/gif":"GIF"}[type];if(known)return known;const ext=String(name).includes(".")?String(name).split(".").pop().slice(0,6).toUpperCase():"";return ext||"File";}
  // How the page can show a file: "image" and "pdf" inline; null for everything else (HEIC, CSV…), which is download-only.
  previewKind(a){return ["image/jpeg","image/png","image/webp","image/gif"].includes(a?.type)?"image":a?.type==="application/pdf"?"pdf":null;}
  fileThumb(model,a,{large=false}={}){
    const url=model.attachmentUrl(a.id);
    return this.previewKind(a)!=="image"||!url?`<span class="file-thumb is-doc ${large?"is-large":""}" aria-hidden="true">${icon("file")}<em>${this.fileKind(a.type,a.name)}</em></span>`:`<span class="file-thumb ${large?"is-large":""}" aria-hidden="true"><img src="${this.attr(url)}" alt="" loading="lazy" decoding="async" draggable="false"></span>`;
  }
  filesCell(model,row,column){
    const list=model.attachmentsFor(row.id,column.key);
    const boardId=model.serverId(model.board?.id);
    if(!list.length&&model.attachmentLoading?.has(boardId))return `<span class="file-thumb skeleton file-skeleton" aria-hidden="true"></span><span class="sr-only">Loading files</span>`;
    if(!list.length&&model.attachmentErrors?.has(boardId))return `<span class="cell-empty files-error" title="Files couldn't load. Open to try again.">${icon("paperclip")}<em aria-hidden="true">!</em></span><span class="sr-only">Files couldn't load</span>`;
    if(!list.length)return `<span class="cell-empty files-empty" data-hint="Add files">${icon("paperclip")}</span>`;
    const shown=list.slice(0,3);
    return `<span class="file-chips" title="${this.attr(list.map(a=>a.name).join(", "))}">${shown.map(a=>this.fileThumb(model,a)).join("")}${list.length>3?`<span class="chip-more">+${list.length-3}</span>`:""}${list.length===1?`<span class="file-chip-name">${this.escape(list[0].name)}</span>`:""}</span>`;
  }
  // state: { uploads, confirm (attachment ID awaiting confirmation), notice }
  showFilesPanel(model,row,column,{uploads=[],confirm=null,notice="",fresh=new Set()}={}){
    const boardId=model.serverId(model.board?.id), loadingFiles=model.attachmentLoading?.has(boardId), failedFiles=model.attachmentErrors?.has(boardId), incompleteFiles=model.attachmentIncomplete?.has(String(boardId)); // O-2: list cut off
    const list=model.attachmentsFor(row.id,column.key), cell=`${row.id}:${column.key}`, ids=`data-id="${this.attr(row.id)}" data-field="${this.attr(column.key)}"`;
    const when=(iso)=>{const d=new Date(iso);return Number.isNaN(d.getTime())?"":d.toLocaleDateString(undefined,{day:"numeric",month:"short",year:"numeric"});};
    const available=model.filesAvailable();
    const upload=(u)=>`<li class="file-row ${u.state==="failed"?"is-failed":"is-uploading"}" data-upload="${this.attr(u.id)}"><span class="file-thumb is-doc" aria-hidden="true">${icon(u.state==="failed"?"close":"upload")}</span><span class="file-meta"><strong>${this.escape(u.name)}</strong>${u.state==="failed"?`<small class="file-error" role="alert">${this.escape(u.error)}</small>`:`<small><span class="upload-text">${this.fileSize(u.size)} · Uploading ${Math.round(u.progress*100)}%</span></small><progress max="100" value="${Math.round(u.progress*100)}" aria-label="Uploading ${this.attr(u.name)}"></progress>`}</span><span class="file-actions">${u.state==="failed"&&u.retryable?`<button type="button" class="icon-button" data-action="retry-upload" ${ids} data-upload="${this.attr(u.id)}" aria-label="${u.duplicate?`Upload ${this.attr(u.name)} anyway`:`Try ${this.attr(u.name)} again`}">${icon(u.duplicate?"upload":"refresh")}</button>`:""}${u.state==="failed"?`<button type="button" class="icon-button" data-action="dismiss-upload" ${ids} data-upload="${this.attr(u.id)}" aria-label="Dismiss">${icon("close")}</button>`:""}</span></li>`;
    const file=(a)=>confirm===a.id
      ?`<li class="file-row is-confirming"><span class="file-meta"><strong>Remove “${this.escape(a.name)}”?</strong><small>Everyone loses access to it. This can't be undone.</small></span><span class="file-actions"><button type="button" class="button secondary small" data-action="cancel-remove-file" ${ids}>Cancel</button><button type="button" class="button danger small" data-action="confirm-remove-file" ${ids} data-file="${this.attr(a.id)}" autofocus>Remove</button></span></li>`
      :`<li class="file-row ${fresh.has(a.id)?"is-fresh":""}"><button type="button" class="file-open" data-action="preview-file" ${ids} data-file="${this.attr(a.id)}" aria-label="Preview ${this.attr(a.name)}">${this.fileThumb(model,a)}<span class="file-meta"><strong>${this.escape(a.name)}${fresh.has(a.id)?`<span class="file-done">${icon("work")} Uploaded</span>`:""}</strong><small>${this.fileKind(a.type,a.name)} · ${this.fileSize(a.size)}${a.uploadedByName?` · ${this.escape(a.uploadedByName)}`:""}${when(a.createdAt)?` · ${when(a.createdAt)}`:""}${this.previewKind(a)?"":" · download only"}</small></span></button><span class="file-actions"><a class="icon-button" data-action="download-file" data-name="${this.attr(a.name)}" href="${this.attr(model.attachmentUrl(a.id,{download:true}))}" download="${this.attr(a.name)}" aria-label="Download ${this.attr(a.name)}">${icon("download")}</a><button type="button" class="icon-button" data-action="request-remove-file" ${ids} data-file="${this.attr(a.id)}" aria-label="Remove ${this.attr(a.name)}">${icon("trash")}</button></span></li>`;
    const picker=available?`<div class="file-drop" data-drop-cell="${this.attr(cell)}"><label class="button primary small file-pick">${icon("upload")} Add files<input type="file" multiple accept=".pdf,.jpg,.jpeg,.png,.webp,application/pdf,image/jpeg,image/png,image/webp" data-action="files-input" ${ids} class="sr-only"></label><small>or drop them here · PDF, JPEG, PNG, WebP · up to 10 MB each</small></div>`:`<p class="popover-copy">Files are stored on the JARC server. Sign in with Microsoft to add or open them.</p>`;
    document.querySelector("#overlay-root").innerHTML=`<div class="popover files-popover" role="dialog" aria-label="${this.attr(column.label)} files" data-cell="${this.attr(cell)}"><div class="popover-title"><strong>${this.escape(column.label)}</strong><small>${list.length?`${list.length} file${list.length===1?"":"s"}`:loadingFiles?"Loading…":failedFiles?"Couldn't load":"No files yet"}</small></div>${picker}${notice?`<p class="popover-copy file-notice" role="status">${this.escape(notice)}</p>`:""}${loadingFiles&&!list.length?`<div class="file-list-skeleton" aria-busy="true" role="status" aria-label="Loading files">${Array.from({length:2},()=>`<div class="file-row"><span class="skeleton file-thumb"></span><span class="file-meta"><span class="skeleton skeleton-text" style="width:62%"></span><span class="skeleton skeleton-text is-small" style="width:38%"></span></span></div>`).join("")}</div>`:""}${failedFiles?`<div class="file-load-error" role="alert"><span>Files couldn't load.</span><button type="button" class="button secondary small" data-action="retry-attachments">Try again</button></div>`:""}${incompleteFiles&&!failedFiles?`<p class="popover-copy file-notice file-list-partial" role="status">This board has more than 20,000 files, so JARC may not list all of this record's files.</p>`:""}${list.length>6?`<label class="file-filter"><span class="sr-only">Find a file in ${this.attr(column.label)}</span>${icon("search")}<input type="search" data-action="files-filter" placeholder="Find a file by name or type" autocomplete="off" spellcheck="false"></label><p class="file-filter-empty" role="status" hidden>No file matches.</p>`:""}<ul class="file-list" aria-live="polite">${uploads.map(upload).join("")}${list.map(file).join("")}</ul></div>`;
  }
  updateUploadProgress(u){const row=document.querySelector(`.file-row[data-upload="${CSS.escape(u.id)}"]`);if(!row)return;const pct=Math.round(u.progress*100);const bar=row.querySelector("progress");if(bar)bar.value=pct;const text=row.querySelector(".upload-text");if(text)text.textContent=`${this.fileSize(u.size)} · ${pct>=100?"Saving…":`Uploading ${pct}%`}`;}
  showFilePreview(model,row,column,a){
    const url=model.attachmentUrl(a.id), ids=`data-id="${this.attr(row.id)}" data-field="${this.attr(column.key)}"`;
    const kind=this.previewKind(a), label=this.fileKind(a.type,a.name);
    const body=kind==="pdf"?`<iframe class="file-preview-frame" src="${this.attr(url)}" title="${this.attr(a.name)}"></iframe>`:kind==="image"?`<img class="file-preview-image" src="${this.attr(url)}" alt="${this.attr(a.name)}">`:"";
    const failed=kind?"This preview can't be shown here. Download the file to open it.":`${label} files can't be previewed in the browser. Download the file to open it.`;
    this.overlay(`<div class="modal file-preview-modal"><div class="modal-head"><div><div class="eyebrow">${this.escape(column.label)} · ${label} · ${this.fileSize(a.size)}${a.uploadedByName?` · ${this.escape(a.uploadedByName)}`:""}</div><h2>${this.escape(a.name)}</h2></div>${this.closeButton()}</div><div class="file-preview-body ${kind?"is-loading":""}" data-preview-state="${kind?"loading":"error"}" data-preview-kind="${kind||"none"}">${body}<div class="file-preview-status" role="status"><span class="loading-spinner" aria-hidden="true"></span><span>Loading preview…</span></div><div class="file-preview-failed" role="alert">${icon("file")}<span>${failed}</span></div></div><div class="modal-actions"><button type="button" class="button secondary" data-action="back-to-files" ${ids}>${icon("left")} All files</button>${kind==="image"?`<button type="button" class="button secondary" data-action="preview-zoom" aria-pressed="false">${icon("search")} <span>Actual size</span></button>`:""}${kind?`<a class="button secondary" href="${this.attr(url)}" target="_blank" rel="noopener">${icon("eye")} Open in new tab</a>`:""}<a class="button primary" data-action="download-file" data-name="${this.attr(a.name)}" href="${this.attr(model.attachmentUrl(a.id,{download:true}))}" download="${this.attr(a.name)}">${icon("download")} Download</a></div></div>`);
  }
  showRenameColumn(model,key) {
    const c=model.board.columns.find(item=>item.key===key); if(!c)return;
    this.overlay(`<form class="modal small-modal" data-action="rename-column-form"><div class="modal-head"><div><div class="eyebrow">${this.escape(model.columnType(c.type)?.label||c.type)} column</div><h2>Edit column</h2></div>${this.closeButton()}</div><input type="hidden" name="key" value="${this.attr(c.key)}"><div class="form-grid"><label class="full">Column name<input name="label" required maxlength="50" value="${this.escape(c.label)}" autofocus></label><label class="full">Description <small class="field-note">optional — shown from the column's ⓘ button</small><textarea name="description" rows="3" maxlength="500" placeholder="${this.attr(COLUMN_GUIDANCE[c.type]||"What belongs in this column?")}">${this.escape(c.description||"")}</textarea></label></div><div class="modal-actions"><button type="button" class="button secondary" data-action="close-overlay">Cancel</button><button class="button primary">Save</button></div></form>`);
  }
  // removable: false leaves out the row's Remove button (removing a stored label needs a workspace admin).
  optionRow(value="",count=0,color="",{removable=true}={}) { const name=this.escape(value||"option"); return `<div class="option-row"><span class="option-swatch" style="${HEX_COLOR.test(color)?`--tone:${color}`:""}" data-tone="${this.tone(value)}" aria-hidden="true"></span><input class="option-name" data-from="${this.escape(value)}" value="${this.escape(value)}" placeholder="Label name" aria-label="Label name" maxlength="40"><select class="option-color" aria-label="Colour for ${name}" data-action="option-color"><option value="">Automatic</option>${LABEL_COLORS.map(([hex,label])=>`<option value="${hex}" ${color.toLowerCase()===hex.toLowerCase()?"selected":""}>${label}</option>`).join("")}</select><small class="option-usage">${count?`${count} record${count===1?"":"s"}`:""}</small><span class="option-order"><button type="button" class="icon-button" data-action="move-option-row" data-direction="up" aria-label="Move ${name} up">${icon("arrowUp")}</button><button type="button" class="icon-button" data-action="move-option-row" data-direction="down" aria-label="Move ${name} down">${icon("arrowDown")}</button></span>${removable?`<button type="button" class="icon-button" data-action="remove-option-row" aria-label="Remove ${name}">${icon("trash")}</button>`:""}</div>`; }
  showOptionEditor(model,key) {
    const c=model.board.columns.find(item=>item.key===key); if(!c)return;
    this.overlay(`<form class="modal small-modal option-editor" data-action="column-options-form"><div class="modal-head"><div><div class="eyebrow">${this.escape(c.label)}</div><h2>Edit labels</h2><p>Renaming a label updates every record that uses it. Removing one clears it from those records.</p></div>${this.closeButton()}</div><input type="hidden" name="key" value="${this.attr(c.key)}"><div class="option-list">${model.effectiveOptions(c).map(o=>this.optionRow(o,model.rows.filter(r=>model.valueList(r[key]).includes(o)).length,model.optionColor(c,o))).join("")}</div><button type="button" class="button ghost add-option-button" data-action="add-option-row">${icon("plus")} Add label</button><div class="modal-actions"><button type="button" class="button secondary" data-action="close-overlay">Cancel</button><button class="button primary">Save options</button></div></form>`);
  }
  showGroupHelp() {
    document.querySelector("#overlay-root").innerHTML=`<div class="popover group-help-popover"><div class="popover-title"><strong>No group column yet</strong></div><p class="popover-copy">Add a Group column to sort records into this board's groups, then turn grouping on.</p><button data-action="add-group-column">${icon("plus")} Add group column</button></div>`;
  }
  showColumnEditor(model, key) { const column=model.board.columns.find((item)=>item.key===key); if(!column)return; document.querySelector("#overlay-root").innerHTML = `<div class="overlay drawer-overlay" data-action="close-overlay"><form class="settings-drawer column-settings-drawer" data-action="edit-column-form"><div class="modal-head"><div><div class="eyebrow">${this.escape(column.type)} column</div><h2>Edit column</h2></div><button type="button" class="icon-button" data-action="close-overlay">${icon("close")}</button></div><input type="hidden" name="key" value="${this.attr(column.key)}"><div class="form-grid"><label class="full">Header name<input name="label" required value="${this.escape(column.label)}"></label><label class="full">Description<textarea name="description" rows="3" maxlength="500" placeholder="${this.attr(COLUMN_GUIDANCE[column.type]||"What belongs in this column?")}">${this.escape(column.description||"")}</textarea></label>${["status","priority","dropdown","owner","files","checkbox"].includes(column.type)?`<p class="field-note full">${["status","priority","dropdown"].includes(column.type)?"Labels, colours and order: use Edit labels in the column menu.":""}</p>`:`<label>Default value<input name="defaultValue" value="${this.escape(column.defaultValue)}"></label>`}<label class="full">Field identifier (metadata only)<input name="connection" value="${this.escape(column.connection)}" placeholder="Optional field identifier"></label><label class="checkbox-label"><input type="checkbox" name="visible" ${column.visible?"checked":""}> Visible</label><label class="checkbox-label"><input type="checkbox" name="required" ${column.required?"checked":""} ${column.key==="serial"?"disabled":""}> Required</label></div><div class="column-actions"><button type="button" data-action="move-column" data-key="${this.attr(column.key)}" data-direction="left">Move left</button><button type="button" data-action="move-column" data-key="${this.attr(column.key)}" data-direction="right">Move right</button><button type="button" data-action="duplicate-column" data-key="${this.attr(column.key)}">Duplicate</button><button type="button" class="danger" data-action="request-delete-column" data-key="${this.attr(column.key)}" ${column.key==="serial"?"disabled":""}>Delete</button></div><div class="modal-actions"><button type="button" class="button secondary" data-action="close-overlay">Cancel</button><button class="button primary">Save column</button></div></form></div>`; }
  showSavedViews(model) { document.querySelector("#overlay-root").innerHTML = `<div class="overlay" data-action="close-overlay"><div class="modal small-modal"><div class="modal-head"><div><div class="eyebrow">Reusable filters</div><h2>Saved views</h2></div><button class="icon-button" data-action="close-overlay">${icon("close")}</button></div><div class="manager-list">${model.board.savedViews.map((view) => `<div class="manager-row"><button class="view-name" data-action="apply-saved-view" data-id="${this.attr(view.id)}">${this.escape(view.name)}<small>${view.status} · ${view.grouped ? "Grouped" : "Table"}</small></button><button class="danger" data-action="delete-saved-view" data-id="${this.attr(view.id)}">Delete</button></div>`).join("") || '<p class="muted-copy">No saved views yet.</p>'}</div><form class="inline-form" data-action="save-view-form"><input name="name" required placeholder="Name current filters" aria-label="Saved view name"><button class="button primary">Save current view</button></form></div></div>`; }
  showProfileMenu(model, auth) { const avatar=this.safeImage(model.profile.avatar) ? `<img src="${this.attr(this.safeImage(model.profile.avatar))}" alt="">` : this.escape(model.profile.initials); document.querySelector("#overlay-root").innerHTML = `<div class="profile-popover modern-profile"><div class="profile-summary"><span class="profile large" style="background:${this.cssColor(model.profile.color,"#0f9489")}">${avatar}</span><div><strong>${this.escape(model.profile.name)}</strong>${model.profile.email?`<small class="profile-email">${this.escape(model.profile.email)}</small>`:""}<small>${this.escape(model.profile.role)}</small></div></div><div class="profile-menu-section"><button data-action="profile-settings">${icon("people")} View profile</button>${(this.apiTokensPanel?.developerVisible?.() ?? this.apiTokensPanel?.visible())?`<button data-action="developer">${icon("command")} Developer</button>`:""}<button data-action="settings">${icon("settings")} Account settings</button><button data-action="notifications">${icon("bell")} Notifications <small>${model.unreadCount}</small></button></div><div class="profile-menu-section"><button data-action="workspace-menu">${icon("board")} Switch workspace</button><button data-action="workspace-manage">${icon("settings")} Manage workspace</button></div><div class="profile-menu-section"><button class="danger" data-action="request-logout">Sign out</button></div></div>`; }
  showProfileSettings(model) { const avatar=this.safeImage(model.profile.avatar) ? `<img src="${this.attr(this.safeImage(model.profile.avatar))}" alt="">` : this.escape(model.profile.initials); document.querySelector("#overlay-root").innerHTML = `<div class="overlay drawer-overlay" data-action="close-overlay"><form class="settings-drawer" data-action="profile-form"><div class="modal-head"><div><div class="eyebrow">Personal account</div><h2>Profile</h2></div><button type="button" class="icon-button" data-action="close-overlay">${icon("close")}</button></div><section class="avatar-editor"><span class="profile xlarge" style="background:${this.cssColor(model.profile.color,"#0f9489")}">${avatar}</span><div><button type="button" class="button secondary" data-action="choose-avatar">Upload photo</button>${this.safeImage(model.profile.avatar)?'<button type="button" class="text-danger" data-action="remove-avatar">Remove</button>':""}<small>PNG, JPG, or WebP up to 1 MB</small></div></section><section class="profile-fields"><label>Username-synced name<input name="name" readonly value="${this.escape(model.profile.name)}"></label><label>Email<input name="email" type="email" value="${this.escape(model.profile.email)}" placeholder="name@company.com"></label><label>Role<input name="role" value="${this.escape(model.profile.role)}"></label><label>Avatar color<input name="color" type="color" value="${this.cssColor(model.profile.color,"#0f9489")}"></label><label>Start screen<select name="startScreen">${["Last opened board","Home","My work"].map((value)=>`<option ${model.profile.startScreen===value?"selected":""}>${value}</option>`).join("")}</select></label></section><div class="modal-actions"><button type="button" class="button secondary" data-action="close-overlay">Cancel</button><button class="button primary">Save profile</button></div></form></div>`; }
  showNotifications(model,filter="all",{loading=false}={}) {
    if(model.feed||loading)return this.showFeed(model,filter,{loading});
    const items=model.notifications.filter(n=>filter==="all"||n.type===filter);
    this.overlay(`<aside class="settings-drawer notification-drawer"><div class="modal-head"><div><div class="eyebrow">Your inbox</div><h2>Notifications</h2></div>${this.closeButton()}</div><div class="notification-tabs">${["all","mentions","assigned"].map(f=>`<button data-action="notification-filter" data-filter="${f}" class="${f===filter?"active":""}">${this.cap(f)}</button>`).join("")}<button data-action="mark-notifications">Mark all read</button></div><div class="notification-list">${items.map(n=>`<button class="notification-item ${n.read?"":"unread"}" data-action="open-notification" data-board="${this.attr(n.boardId)}" data-workspace="${this.attr(n.workspaceId)}"><span class="record-avatar">${icon("bell")}</span><span><strong>${this.escape(n.text)}</strong><small>${this.relative(n.at)}</small></span></button>`).join("")||`<div class="quiet-empty">${icon("bell")}<span><strong>You're all caught up</strong><small>No ${filter==="all"?"new activity":filter} to show.</small></span></div>`}</div></aside>`,"drawer-overlay");
  }

  feedItem(model,n){
    const mine=Boolean(n.actorId&&n.actorId===model.me), who=mine?"You":n.actorName||"Unknown user", where=[n.boardName||n.workspaceName,n.recordName].filter(Boolean).join(" · ");
    const when=new Date(n.at), full=Number.isNaN(when.getTime())?"":FORMATS.stamp.format(when);
    return `<button class="notification-item ${model.feedUnread(n)?"unread":""} ${mine?"is-mine":""}" data-action="open-notification" data-board="${this.attr(n.boardId||"")}" data-workspace="${this.attr(n.workspaceId||"")}"><span class="person-avatar actor-avatar ${n.actorName?"":"is-unknown"} ${mine?"is-you":""}" aria-hidden="true">${this.escape(n.actorName?this.initials(n.actorName):"?")}</span><span class="notification-body"><strong><span class="actor-name">${this.escape(who)}</span> ${this.escape(n.text.charAt(0).toLowerCase()+n.text.slice(1))}</strong>${where?`<small class="notification-where">${this.escape(where)}</small>`:""}<small><time datetime="${this.attr(n.at)}" title="${this.attr(full)}">${this.relative(n.at)}</time></small></span></button>`;
  }
  showFeed(model,filter="all",{loading=false}={}){
    const feed=model.feed||[], items=filter==="all"?feed:filter==="assigned"?feed.filter(n=>n.actorId!==model.me&&(n.assigned||[]).some(a=>a.to.includes(model.me)&&!a.from.includes(model.me))):feed.filter(n=>n.actorId!==model.me&&((n.mentions||[]).includes(model.me)||n.replyTo===model.me));
    const body=loading&&!model.feed?this.feedSkeleton():items.map(n=>this.feedItem(model,n)).join("")||`<div class="quiet-empty">${icon("bell")}<span><strong>You're all caught up</strong><small>${filter==="mentions"?"When a colleague mentions you or replies to your update, it appears here.":filter==="assigned"?"Records assigned to you by colleagues appear here.":"Changes made by you and your colleagues appear here."}</small></span></div>`;
    this.overlay(`<aside class="settings-drawer notification-drawer"><div class="modal-head"><div><div class="eyebrow">Activity across your workspaces</div><h2>Notifications</h2></div>${this.closeButton()}</div><div class="notification-tabs">${["all","mentions","assigned"].map(f=>`<button data-action="notification-filter" data-filter="${f}" class="${f===filter?"active":""}">${this.cap(f)}</button>`).join("")}<button data-action="mark-notifications">Mark all read</button></div><div class="notification-list" aria-busy="${loading}">${body}</div></aside>`,"drawer-overlay");
  }

  shortcutLabel(){return typeof CommandCenter==="function"?CommandCenter.shortcutLabel():"Ctrl K";}
  // Global search: CommandCenter.js (Phase 14) provides showCommandPalette.
  showDescription(model) { document.querySelector("#overlay-root").innerHTML = `<div class="overlay" data-action="close-overlay"><form class="modal small-modal" data-action="description-form"><div class="modal-head"><div><div class="eyebrow">Board context</div><h2>Board description</h2></div><button type="button" class="icon-button" data-action="close-overlay">${icon("close")}</button></div><div class="form-grid"><label class="full">Description<textarea name="description" rows="4" maxlength="240" placeholder="What is this board used for?">${this.escape(model.board.description)}</textarea></label></div><div class="modal-actions"><button type="button" class="button secondary" data-action="close-overlay">Cancel</button><button class="button primary">Save description</button></div></form></div>`; }
  // A board's count in the sidebar, without redrawing the page.
  patchBoardCount(boardId, count) { const badge = this.root.querySelector(`.board-nav[data-board-context="${CSS.escape(String(boardId))}"] .nav-count`); if (badge) badge.textContent = Number(count).toLocaleString(); }
  // Whether this person is offered the Excel and CSV wizard: the feature is on, the server can run it, and they may add to this workspace.
  canImportFile(model) { return Boolean(model.storage?.canFilterOnServer&&model.features?.spreadsheetImports&&model.workspace&&model.workspace.role!=="VIEWER"); }
  showImport(model) {
    this.overlay(`<div class="modal import-modal"><div class="modal-head"><div><div class="eyebrow">1 · Upload</div><h2>Import into ${this.escape(model.board.name)}</h2></div>${this.closeButton()}</div><p>Append records to this board. Your existing records stay in place.</p>${this.canImportFile(model)?`<button class="import-upload" data-action="xl-import-new">${icon("import")}<strong>Create a new board from an Excel or CSV file</strong><small>Up to 25 MB and 100,000 rows. You check everything first, and it keeps running if you close this window.</small></button>`:""}<button class="import-upload" data-action="choose-import-file">${icon("import")}<strong>Choose a CSV or JSON file</strong><small>${model.storage?.canFilterOnServer?"Up to 5,000 rows, added in one step.":"For Excel, save your worksheet as CSV first."}</small></button><form class="paste-import" data-action="paste-import-form"><label>Or paste CSV data<textarea name="text" rows="6" placeholder="Record / Serial,Owner,Status&#10;RR-001,M,New" required></textarea></label><div class="modal-actions"><button type="button" class="button secondary" data-action="close-overlay">Cancel</button><button class="button primary">Preview and map columns</button></div></form></div>`);
    window.dispatchEvent(new Event("jarc-import-open"));
  }

  refreshCommentIndicator(model,id){document.querySelectorAll(`[data-action="open-updates"][data-id="${CSS.escape(String(id))}"]`).forEach((b)=>{const row=model.rows.find((r)=>String(r.id)===String(id));if(row)b.outerHTML=this.commentButton(model,row);});}
  // Quick create (like monday.com's "+ Add item"): the Name, the group, and only the columns this board REQUIRES that have no
  // default (none on most boards). Everything else starts empty or with its configured default, and is filled in later.
  // "More fields…" opens the full form with what was typed. The server gives the record its ID.
  showQuickCreate(model,{group=""}={}) {
    const groups=model.activeGroups, chosen=groups.includes(group)?group:(groups[0]||"");
    const required=model.quickCreateColumns.map((c)=>{
      const label=`${this.escape(c.label)} <span class="required-mark" aria-hidden="true">*</span>`, name=this.attr(c.key);
      let input;
      if(["status","priority","dropdown"].includes(c.type))input=`<select name="${name}" required><option value="">Select…</option>${model.effectiveOptions(c).map((o)=>`<option>${this.escape(o)}</option>`).join("")}</select>`;
      else input=`<input name="${name}" required type="${({date:"date",number:"number",email:"email",phone:"tel",link:"url"})[c.type]||"text"}" ${c.type==="number"?'step="any"':""} autocomplete="off">`;
      return `<label data-column-key="${this.attr(c.key)}">${label}${input}</label>`;
    }).join("");
    const groupField=groups.length>1?`<label>Group<select name="group">${groups.map((g)=>`<option value="${this.escape(g)}" ${g===chosen?"selected":""}>${this.escape(g)}</option>`).join("")}</select></label>`:`<input type="hidden" name="group" value="${this.escape(chosen)}">`;
    const nameLabel=this.escape(model.board.columns.find((c)=>c.key==="serial")?.label||"Name");
    this.overlay(`<form class="modal quick-create-modal" data-action="quick-create-form" novalidate aria-labelledby="quick-create-title"><div class="modal-head"><div><div class="eyebrow">${this.escape(model.board.name)}</div><h2 id="quick-create-title">New record</h2></div>${this.closeButton()}</div>
      <div class="quick-create-fields"><label class="quick-create-name">${nameLabel} <span class="required-mark" aria-hidden="true">*</span><input name="serial" required maxlength="255" autocomplete="off" placeholder="Type a name, press Enter" aria-describedby="quick-create-help"></label>${groupField}${required}</div>
      <p id="quick-create-help" class="field-note">${required?"Only the required fields are asked for here.":"Only the name is needed."} Add everything else later, in the table or the record.</p>
      <p class="quick-create-error form-error" role="alert"></p>
      <div class="modal-actions"><button type="button" class="button secondary" data-action="quick-create-more">More fields…</button><button class="button primary" data-role="quick-create-submit">Create</button></div></form>`,"quick-create-overlay");
    document.querySelector('#overlay-root form.quick-create-modal input[name="serial"]')?.focus();
  }
  showRecordForm(model,row=null,{tab="fields",prefill=null}={}) {
    const editing=Boolean(row); if(row)model.rememberRecord(row);
    const owners=[...new Set(["Unassigned",model.profile.initials,...model.members.map(m=>m.name),...model.rows.map(r=>r[model.ownerColumn?.key]).filter(Boolean)])];
    // Fields come only from this board's columns: add, rename or delete a column and the form follows.
    // Hidden columns stay out of New Record unless required with no default, so a record can always be saved.
    const columns=model.board.columns.filter(c=>editing||c.visible!==false||c.key==="serial"||(c.required&&!model.hasValue(c.defaultValue))), primaryColumn=columns.find(c=>c.key==="serial")||columns[0];
    const placeholders={text:"Add text",number:"0",email:"name@example.com",phone:"Phone number",link:"https://"};
    const fields=columns.map(c=>{
      const primary=c===primaryColumn, val=row?.[c.key]??prefill?.[c.key]??c.defaultValue??"", required=c.required?"required":"", attrs=`data-column-key="${this.escape(c.key)}" data-column-type="${this.escape(c.type)}"`;
      const label=`${this.escape(c.label)}${c.required?' <span class="required-mark" aria-hidden="true">*</span>':""}${!model.columnShown(c)?' <small class="field-note">Hidden in this view</small>':""}`;
      // A column the server is converting (G4): shown, never submitted (no name), so new and edited records leave it out.
      if(model.isConvertingColumn?.(c.key))return `<div class="${primary?"full":""} converting-field" ${attrs}><span class="drawer-field-label">${label}</span><small class="field-note">Being converted to another type. It can't be edited until the conversion finishes.</small></div>`;
      // Files: the record's attachments (download here; add, preview or remove in the Files panel).
      // Connect / Mirror: shown as in the table (names, mirrored values, lock, partial mark); links are changed from the table.
      if(c.type==="connect"||c.type==="mirror"){if(!editing)return "";return `<div class="full drawer-relation" ${attrs}><span class="drawer-field-label">${label}</span><div class="drawer-relation-value">${this.relationDisplay(row,c,model,{drawer:true})}</div></div>`;}
      if(c.type==="files"){if(!editing)return "";const list=model.attachmentsFor(row.id,c.key);return `<div class="full drawer-files" ${attrs}><span class="drawer-field-label">${label}</span><div class="drawer-file-list">${list.map((a)=>`<span class="drawer-file">${this.fileThumb(model,a)}<span class="file-meta"><strong>${this.escape(a.name)}</strong><small>${this.fileKind(a.type,a.name)} · ${this.fileSize(a.size)}${a.uploadedByName?` · ${this.escape(a.uploadedByName)}`:""}</small></span><a class="icon-button" data-action="download-file" data-name="${this.attr(a.name)}" href="${this.attr(model.attachmentUrl(a.id,{download:true}))}" download="${this.attr(a.name)}" aria-label="Download ${this.attr(a.name)}">${icon("download")}</a></span>`).join("")||'<small class="field-note">No files yet.</small>'}</div><button type="button" class="button secondary small" data-action="drawer-files" data-id="${this.attr(row.id)}" data-field="${this.attr(c.key)}">${icon("paperclip")} ${list.length?"Manage files":"Add files"}</button></div>`;}
      let input, layout=primary?"full":"";
      if(model.isMultiColumn(c)){const chosen=model.valueList(val),pool=c.type==="owner"?this.cellOptions(model,c):model.effectiveOptions(c),choices=[...new Set([...chosen,...pool])];input=`<span class="choice-group" role="group" aria-label="${this.escape(c.label)}">${choices.map(o=>`<label class="choice-chip"><input type="checkbox" name="${this.attr(c.key)}" value="${this.escape(o)}" ${chosen.includes(o)?"checked":""}><span>${c.type==="owner"?this.escape(model.personLabel(o)):this.pill(o,model.optionColor(c,o))}</span></label>`).join("")||`<small class="field-note">${c.type==="owner"?"No one to assign yet.":"No labels yet."}</small>`}</span>`;layout="full";}
      else if(c.type==="owner")input=`<input name="${this.attr(c.key)}" list="record-owners" value="${this.escape(val||"Unassigned")}" ${required}>`;
      else if(["status","priority","group","dropdown"].includes(c.type)){const options=[...new Set([val,...model.effectiveOptions(c)].filter(Boolean))];input=`<select name="${this.attr(c.key)}" ${required}><option value="">Select…</option>${options.map(o=>`<option ${val===o?"selected":""}>${this.escape(o)}</option>`).join("")}</select>`;}
      else if(c.type==="checkbox")return `<label class="checkbox-field" ${attrs}><input type="checkbox" name="${this.attr(c.key)}" ${val?"checked":""}><span>${label}</span></label>`;
      else if(c.key==="notes"){input=`<textarea name="${this.attr(c.key)}" rows="4" placeholder="Add notes" ${required}>${this.escape(val)}</textarea>`;layout="full";}
      else input=`<input name="${this.attr(c.key)}" type="${({date:"date",number:"number",email:"email",phone:"tel",link:"url"})[c.type]||"text"}" value="${this.escape(val)}" placeholder="${primary?"Untitled":placeholders[c.type]||""}" ${required} ${primary?"autofocus":""}>`;
      return `<label class="${layout}" ${attrs}>${label}${input}</label>`;
    }).join("")+(!editing&&prefill&&model.groupField in prefill&&!columns.some((c)=>c.key===model.groupField)?`<input type="hidden" name="${this.attr(model.groupField)}" value="${this.escape(prefill[model.groupField])}">`:"");
    const schemaHint=!editing&&columns.length===1?`<p class="record-form-hint">This board has one column. <button type="button" class="link-button" data-action="add-column">Add a column</button> to capture more details.</p>`:"";
    this.overlay(`<form class="record-drawer" data-action="record-form"><div class="modal-head"><div><div class="eyebrow">${this.escape(model.workspace?.name||"")}${model.workspace?" · ":""}${this.escape(model.board.name)}</div><h2 class="record-title">${editing?this.escape(row.serial||"Untitled record"):"New record"}</h2>${editing?(()=>{const list=model.visibleRows,i=list.findIndex((r)=>r.id===row.id);return `<p class="record-meta">${i>=0?`Record ${i+1} of ${list.length}`:""}${row.updatedAt?` · Updated ${this.relative(row.updatedAt)}`:""}${row.createdAt?` · Created ${this.time(row.createdAt)}`:""}</p>`;})():""}</div><div class="drawer-navigation">${editing?`<button class="icon-button" type="button" data-action="adjacent-record" data-id="${this.attr(row.id)}" data-direction="-1" aria-label="Previous record">${icon("left")}</button><button class="icon-button" type="button" data-action="adjacent-record" data-id="${this.attr(row.id)}" data-direction="1" aria-label="Next record">${icon("right")}</button>`:""}${this.closeButton()}</div></div><input type="hidden" name="id" value="${this.attr(row?.id||"")}">${editing?this.recordTabs(model,row):""}<div class="drawer-body"><div class="drawer-panel" data-panel="fields" id="drawer-panel-fields" role="${editing?"tabpanel":"group"}"><div class="record-form-grid">${fields}</div>${schemaHint}<datalist id="record-owners">${owners.map(o=>`<option value="${this.escape(o)}"></option>`).join("")}</datalist></div>${editing?`<div class="drawer-panel" data-panel="updates" id="drawer-panel-updates" role="tabpanel" hidden><div class="updates-panel" data-record="${this.attr(row.id)}"></div></div><div class="drawer-panel" data-panel="files" id="drawer-panel-files" role="tabpanel" hidden></div>`:""}${editing?`<div class="drawer-panel" data-panel="activity" id="drawer-panel-activity" role="tabpanel" hidden><section class="record-activity"><h3>Activity</h3>${(row.activity||[]).slice().reverse().slice(0,8).map(a=>`<div><span class="activity-dot"></span><span><strong>${this.escape(a.text)}</strong><small>${this.escape(a.by||"")} · ${this.relative(a.at)}</small></span></div>`).join("")||'<p>History is recorded from your next change.</p>'}${row.createdAt?`<small>Created ${this.time(row.createdAt)}</small>`:""}${row.updatedAt?`<small>Updated ${this.time(row.updatedAt)}</small>`:""}</section></div>`:""}</div><div class="modal-actions">${editing?`<button type="button" class="icon-button danger" data-action="delete" data-id="${this.attr(row.id)}" aria-label="Delete record">${icon("trash")}</button><button type="button" class="button secondary" data-action="archive-item" data-id="${this.attr(row.id)}">${row.archived?"Restore":"Archive"}</button>`:""}<span class="modal-spacer"></span><button type="button" class="button secondary" data-action="close-overlay">Cancel</button><button class="button primary">${editing?"Save changes":"Create record"}</button></div></form>`,"drawer-overlay");
    // What each field showed when the form opened: saving an existing record sends only fields changed here.
    const form=document.querySelector('#overlay-root form.record-drawer'); if(form)form.dataset.initial=JSON.stringify(this.formValues(form));
    if(editing){this.setupRecordTabs(model,row,tab);this.onRecordDrawer?.(row,tab);}
  }

  // The record form's current values, keyed by column (lists for multi-value fields).
  formValues(form){
    const out={};
    for(const field of form.querySelectorAll("[data-column-key]")){
      const key=field.dataset.columnKey, inputs=[...field.querySelectorAll(`[name="${CSS.escape(key)}"]`)];
      if(!inputs.length)continue;
      if(field.querySelector(".choice-group"))out[key]=inputs.filter(i=>i.checked).map(i=>i.value);
      else if(inputs[0].type==="checkbox")out[key]=inputs[0].checked;
      else out[key]=inputs[0].value;
    }
    return out;
  }
  // Puts a value into one record-form field (used when a colleague changes a field you haven't touched).
  setFormValue(form,key,value){
    const field=form.querySelector(`[data-column-key="${CSS.escape(key)}"]`); if(!field)return;
    const inputs=[...field.querySelectorAll(`[name="${CSS.escape(key)}"]`)];
    if(field.querySelector(".choice-group")){const list=Array.isArray(value)?value:[];inputs.forEach(i=>{i.checked=list.includes(i.value);});return;}
    if(inputs[0]?.type==="checkbox"){inputs[0].checked=Boolean(value);return;}
    if(inputs[0]?.tagName==="SELECT"&&value&&![...inputs[0].options].some(o=>o.value===value))inputs[0].add(new Option(value,value));
    if(inputs[0])inputs[0].value=value??"";
  }
  formNotice(form,html,kind="info"){let box=form.querySelector(".form-live-notice");if(!box){box=document.createElement("div");box.className="form-live-notice";box.setAttribute("role","status");form.querySelector(".drawer-body")?.prepend(box);}box.dataset.kind=kind;box.innerHTML=html;}

  // Skeleton rows while a board's records load (shape of the table, no flashing spinner).
  // Desktop: the records table fills the rest of the window and scrolls inside the board (its header stays visible).
  // --table-top: where the table starts. --table-below: what the page still needs under it (what follows it in the board,
  // the board's padding and margins, its containers' bottom padding), measured from the board itself so it never depends on
  // the table's own height or on anything stretched to the window; the table's height leaves room for it, so the page
  // doesn't scroll as well as the list (it used to by that amount).
  fitBoard(){
    const wrap=this.root?.querySelector?.(".board-view-region .table-wrap"),style=document.documentElement?.style;
    // Off a board (or a layout without the table): a board's measurements never size another screen's table.
    if(!wrap){style?.removeProperty?.("--table-top");style?.removeProperty?.("--table-below");return;}
    // Both rects are read before either variable changes (a change re-lays the board out; mixing old and new rects was off).
    const r=wrap.getBoundingClientRect(),top=Math.ceil(r.top+window.scrollY),surface=wrap.closest(".board-surface"),bottom=surface?.getBoundingClientRect().bottom;
    if(top>0)style.setProperty("--table-top",`${top}px`);
    if(!surface||typeof getComputedStyle!=="function")return;
    let below=bottom-r.bottom;
    for(let el=surface;el&&el!==document.documentElement;el=el.parentElement){const s=getComputedStyle(el);below+=parseFloat(s.marginBottom)||0;if(el!==surface)below+=(parseFloat(s.paddingBottom)||0)+(parseFloat(s.borderBottomWidth)||0);}
    style.setProperty("--table-below",`${Math.max(0,Math.ceil(below))}px`);
  }
  // ---- Motion (Phase 4). Animations only when what the person is looking at changes (another screen, board or view;
  // records finishing loading), never on routine re-renders such as live updates. Off with "reduce motion".
  reducedMotion(){return Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);}
  // The selected-board indicator animates once per board change; renders that follow within its duration (records
  // arriving) continue it where it was instead of restarting or dropping it.
  continueNavSelect(){const pill=this.root.querySelector(".sidebar .board-nav.selected"),since=performance.now()-(this.navSelectAt||-1e9);if(!pill||since>=160||this.reducedMotion())return;pill.style.animationDelay=`-${Math.round(since)}ms`;pill.classList.add("nav-select");pill.addEventListener("animationend",()=>{pill.classList.remove("nav-select");pill.style.animationDelay="";},{once:true});}
  // Restarts a one-off animation class on an element.
  play(element,className){if(!element||this.reducedMotion())return;element.classList.remove(className);void element.offsetWidth;element.classList.add(className);element.addEventListener("animationend",()=>element.classList.remove(className),{once:true});}
  afterRender(model){
    if(typeof this.root?.querySelector!=="function")return; // rendered without a DOM (unit tests)
    this.fitBoard();
    const screenKey=[model.screen,model.workspace?.id||"",model.screen==="board"?model.board?.id||"":""].join("|");
    const viewKey=`${screenKey}|${model.currentView}|${model.showArchived?1:0}`;
    const region=this.root.querySelector(".board-view-region"), busy=Boolean(region?.querySelector('[aria-busy="true"]'));
    if(this.motionKeys&&screenKey!==this.motionKeys.screen){this.root.querySelectorAll(".workspace > :not(.topbar)").forEach((el)=>this.play(el,"view-enter"));if(model.screen==="board")this.navSelectAt=performance.now();}
    else if(this.motionKeys&&viewKey!==this.motionKeys.view)this.play(region,"view-enter");
    else if(this.motionKeys?.busy&&!busy&&viewKey===this.motionKeys.view)this.play(region,"content-ready");
    this.motionKeys={screen:screenKey,view:viewKey,busy};
    this.continueNavSelect();
  }
  // Closing a menu, dialog or drawer: the page updates at once (nothing waits for an animation), while a copy of what
  // closed fades out on a separate, inert layer that the page's own code and selectors never see (a shadow root).
  exitLayer(){
    if(this.exitHost?.isConnected)return this.exitHost;
    if(typeof CSSStyleSheet!=="function"||!document.body.attachShadow)return null;
    try{
      const host=document.createElement("div");host.id="jarc-exit-layer";host.setAttribute("aria-hidden","true");host.inert=true;
      const shadow=host.attachShadow({mode:"open"}), sheet=new CSSStyleSheet();
      const rules=[...document.styleSheets].flatMap((s)=>{try{return [...s.cssRules].map((r)=>r.cssText);}catch{return [];}});
      sheet.replaceSync(`:host{position:fixed;inset:0;z-index:69;pointer-events:none;contain:strict}${rules.join("\n")}`);
      shadow.adoptedStyleSheets=[sheet];document.body.append(host);this.exitHost=host;return host;
    }catch{return null;}
  }
  exitGhost(root){
    if(!root?.children.length||this.reducedMotion())return;
    const host=this.exitLayer();if(!host)return;
    const layer=document.createElement("div");layer.className="exit-ghost";
    for(const child of root.children){const clone=child.cloneNode(true);clone.querySelectorAll("[id]").forEach((el)=>el.removeAttribute("id"));clone.classList.add("is-exiting");layer.append(clone);}
    host.shadowRoot.append(layer);
    setTimeout(()=>layer.remove(),260);
  }
  // Loading placeholders shaped like the view that is loading (they appear only if loading takes over ~150 ms).
  boardSkeleton(model){
    const view=model.currentView, line=(w,cls="")=>`<span class="skeleton skeleton-text ${cls}" style="width:${w}"></span>`;
    const wrap=(cls,inner,label="Loading records")=>`<section class="data-region skeleton-region ${cls}" aria-busy="true"><div role="status" aria-label="${label}">${inner}</div><span class="sr-only">${label}…</span></section>`;
    if(view==="kanban")return wrap("skeleton-kanban",Array.from({length:4},(_,c)=>`<div class="skeleton-lane">${line("46%")}${Array.from({length:3-(c%2)},(_,i)=>`<div class="skeleton-card">${line(["78%","64%","70%"][i])}${line("42%","is-small")}</div>`).join("")}</div>`).join(""));
    // The Calendar view is an agenda ("Records by date"): a header, then date cards.
    if(view==="calendar")return wrap("skeleton-calendar",`<div class="skeleton-calendar-head">${line("130px")}${line("70px","is-small")}</div><div class="skeleton-agenda">${Array.from({length:6},(_,i)=>`<div class="skeleton-list-card">${line("34%","is-small")}${line(["62%","48%","70%"][i%3])}</div>`).join("")}</div>`);
    if(view==="list")return wrap("skeleton-list",Array.from({length:6},(_,i)=>`<div class="skeleton-list-card">${line(["38%","52%","44%"][i%3])}${line(["62%","48%","70%"][i%3],"is-small")}</div>`).join(""));
    return this.skeletonRows(model);
  }
  feedSkeleton(count=5){return `<div class="feed-skeleton" aria-busy="true" role="status" aria-label="Loading activity">${Array.from({length:count},(_,i)=>`<div class="feed-skeleton-item"><span class="skeleton skeleton-avatar"></span><span class="feed-skeleton-lines"><span class="skeleton skeleton-text" style="width:${[72,58,80,64,50][i%5]}%"></span><span class="skeleton skeleton-text is-small" style="width:${[30,24,36][i%3]}%"></span></span></div>`).join("")}<span class="sr-only">Loading activity…</span></div>`;}
  // ---- Views (Phase 5). "+ Views": a new view (a column configuration of this board, as a table); optional layouts;
  // the board's views; archived records.
  showViewsMenu(model){
    const views=model.board.savedViews||[], icons=Object.fromEntries(VIEW_TYPES.map(([t,,i])=>[t,i])), current=model.activeView;
    document.querySelector("#overlay-root").innerHTML=`<div class="popover views-menu" role="menu" aria-label="Views"><button role="menuitem" class="views-menu-primary" data-action="new-view" data-type="table">${icon("plus")}<span><strong>New view</strong><small>Choose its columns, filters and sorting</small></span></button><button role="menuitem" data-action="duplicate-view" ${current?`data-id="${this.attr(current.id)}"`:""}>${icon("copy")} Duplicate ${current?`“${this.escape(current.name)}”`:"Main Table"}</button><div class="menu-section-label" role="presentation">Other layouts</div>${VIEW_TYPES.filter(([t])=>t!=="table").map(([type,label,ic])=>`<button role="menuitem" data-action="new-view" data-type="${type}">${icon(ic)} ${label} view</button>`).join("")}${views.length?`<div class="menu-section-label" role="presentation">This board's views</div>${views.map((v)=>`<button role="menuitem" data-action="open-view" data-id="${this.attr(v.id)}">${icon(icons[v.view]||"layout")} ${this.escape(v.name)}</button>`).join("")}`:""}<div class="menu-separator" role="separator"></div><button role="menuitem" data-action="archived-view">${icon("archive")} Archived records <small class="menu-count">${model.archivedCount}</small></button></div>`;
  }
  showNewView(model,type){
    const meta=VIEW_TYPES.find(([t])=>t===type)||VIEW_TYPES[0], base=type==="table"?"New view":`${meta[1]} view`;
    this.overlay(`<form class="modal small-modal" data-action="create-view-form"><div class="modal-head"><div><div class="eyebrow">${type==="table"?"New view":`New ${this.escape(meta[1].toLowerCase())} view`}</div><h2>Name this view</h2></div>${this.closeButton()}</div><input type="hidden" name="type" value="${this.attr(meta[0])}"><div class="form-grid"><label class="full">View name<input name="name" required maxlength="60" value="${this.attr(model.uniqueViewName(base))}" autofocus></label>${model.personalViewsAvailable?`<label class="full checkbox-field"><input type="checkbox" name="personal" ${model.canEditSharedViews?"":"checked disabled"}> Only me (a personal view nobody else sees)</label>`:""}<p class="field-note full">It starts with Main Table's columns. Hide columns, filter and sort, then use “Save to this view”. ${!model.personalViewsAvailable?"A view is seen by everyone on this board.":model.canEditSharedViews?"A shared view is seen by everyone on this board.":"As a viewer, your views are personal."} Views show the same records; nothing is copied or deleted.</p></div><div class="modal-actions"><button type="button" class="button secondary" data-action="close-overlay">Cancel</button><button class="button primary">Create view</button></div></form>`);
  }
  showViewMenu(model,id){
    const v=model.board.savedViews.find((x)=>String(x.id)===String(id));if(!v)return;
    const manage=model.canManageView(v),own=model.isOwnView(v),item=(action,ic,text,extra="")=>`<button role="menuitem" data-action="${action}" data-id="${this.attr(v.id)}"${extra}>${icon(ic)} ${text}</button>`;
    const share=own&&model.canEditSharedViews&&(v.personal||model.personalViewsAvailable)?(v.personal?item("view-personal","people","Share with the board",' data-personal="0"'):item("view-personal","lock","Make personal (only me)",' data-personal="1"')):"";
    document.querySelector("#overlay-root").innerHTML=`<div class="popover view-menu" role="menu" aria-label="${this.attr(v.name)} view"><div class="popover-title"><strong>${this.escape(v.name)}</strong><small>${this.escape((VIEW_TYPES.find(([t])=>t===v.view)||VIEW_TYPES[0])[1])} layout · ${v.personal?"only you":"shared with the board"}</small></div>${model.viewChanged&&manage?`<button role="menuitem" data-action="save-active-view">${icon("work")} Save to this view</button>`:""}${model.viewChanged?item("revert-view","refresh","Revert to saved"):""}${manage?item("rename-view","edit","Rename"):""}${item("duplicate-view","copy","Duplicate")}${share}${this.boardLinks?item("copy-view-link","link","Copy view link"):""}${manage?`<div class="menu-separator" role="separator"></div><button role="menuitem" class="danger" data-action="request-delete-view" data-id="${this.attr(v.id)}">${icon("trash")} Delete view</button>`:`<p class="menu-note">Only editors can change shared views. Duplicate it to make your own.</p>`}</div>`;
  }
  showRenameView(model,id){
    const v=model.board.savedViews.find((x)=>String(x.id)===String(id));if(!v)return;
    this.overlay(`<form class="modal small-modal" data-action="rename-view-form"><div class="modal-head"><div><div class="eyebrow">View</div><h2>Rename view</h2></div>${this.closeButton()}</div><input type="hidden" name="id" value="${this.attr(v.id)}"><div class="form-grid"><label class="full">View name<input name="name" required maxlength="60" value="${this.attr(v.name)}" autofocus></label></div><div class="modal-actions"><button type="button" class="button secondary" data-action="close-overlay">Cancel</button><button class="button primary">Save</button></div></form>`);
  }
  // Display columns (toolbar): search, All columns, a checkbox per column, how many are shown, and — in a view —
  // "Save to this view" when there are unsaved changes. Item is always shown. Hiding never deletes a column or data.
  columnPickerList(model,query=""){
    const q=query.trim().toLowerCase(), cols=model.orderedColumns.filter((c)=>!q||c.label.toLowerCase().includes(q));
    return cols.map((c)=>{const on=model.columnShown(c),primary=c.key==="serial";return `<label class="column-pick ${primary?"is-primary":""}"><input type="checkbox" data-action="column-toggle" data-key="${this.attr(c.key)}" ${on?"checked":""} ${primary?'disabled title="The Item column is always shown"':""}><span class="column-pick-icon">${icon(columnTypeIcons[c.type]||"text")}</span><span class="column-pick-label">${this.mark(c.label,q)}</span>${primary?'<small>Always shown</small>':""}</label>`;}).join("")||`<p class="popover-copy">No column matches “${this.escape(query)}”.</p>`;
  }
  columnPickerFooter(model){
    const total=model.board.columns.length, shown=model.board.columns.filter((c)=>model.columnShown(c)).length, view=model.activeView;
    return `<div class="column-picker-count" role="status" aria-live="polite">${shown} of ${total} columns shown</div>${view?(model.viewChanged?`<div class="column-picker-save"><span>Unsaved changes to “${this.escape(view.name)}”</span><button type="button" class="button primary small" data-action="save-active-view">Save to this view</button></div>`:`<p class="column-picker-note">Saved in “${this.escape(view.name)}”. Other views are not affected.</p>`):`<p class="column-picker-note">Main Table: changes are saved for everyone on this board.</p>`}`;
  }
  showColumnPicker(model,query=""){
    const total=model.board.columns.length, shown=model.board.columns.filter((c)=>model.columnShown(c)).length, all=shown===total;
    const existing=document.querySelector("#overlay-root .column-picker");
    if(existing){existing.querySelector(".column-pick-list").innerHTML=this.columnPickerList(model,query);existing.querySelector(".column-picker-footer").innerHTML=this.columnPickerFooter(model);const box=existing.querySelector('[data-action="column-toggle-all"]');box.checked=all;box.indeterminate=!all&&shown>1;return;}
    document.querySelector("#overlay-root").innerHTML=`<div class="popover column-picker" role="dialog" aria-label="Display columns"><div class="popover-title"><strong>Display columns</strong><small>${model.activeView?this.escape(model.activeView.name):"Main Table"}</small></div><label class="column-picker-search">${icon("search")}<input data-action="column-picker-search" placeholder="Search columns" aria-label="Search columns" autocomplete="off" autofocus></label><label class="column-pick column-pick-all"><input type="checkbox" data-action="column-toggle-all" ${all?"checked":""}><span class="column-pick-label">All columns</span></label><div class="column-pick-list">${this.columnPickerList(model,query)}</div>${model.serverBacked?`<label class="column-pick column-pick-system"><input type="checkbox" data-action="record-id-toggle" ${model.recordIdShown?"checked":""}><span class="column-pick-label">Record ID</span><small>System · for you</small></label>`:""}<div class="column-picker-footer">${this.columnPickerFooter(model)}</div></div>`;
    const box=document.querySelector('#overlay-root [data-action="column-toggle-all"]');if(box)box.indeterminate=!all&&shown>1;
  }
  // Default column widths by type (until someone resizes a column): wide enough for typical content, never wider.
  colWidth(column){const own=this.model?.columnWidthFor?.(column)||column.width;if(own)return own;return column.key==="serial"?260:({checkbox:110,number:120,date:150,status:160,priority:150,dropdown:170,owner:170,files:170,email:220,phone:160,link:220,group:160,text:220})[column.type]||180;}
  // Global search: highlights each occurrence of the query in plain text (escaped).
  mark(text,q){const s=String(text??"");if(!q)return this.escape(s);const lower=s.toLowerCase(),needle=q.toLowerCase();let out="",at=0,i;while((i=lower.indexOf(needle,at))>=0){out+=this.escape(s.slice(at,i))+`<mark>${this.escape(s.slice(i,i+needle.length))}</mark>`;at=i+needle.length;}return out+this.escape(s.slice(at));}
  // ---- Phase 6: floating bulk-action bar (selected records), move targets, guarded bulk delete.
  showMoveTargets(model){
    const targets=model.moveTargets([...model.selected]);
    document.querySelector("#overlay-root").innerHTML=`<div class="popover move-targets" role="menu" aria-label="Move records to"><div class="popover-title"><strong>Move ${model.selected.size} record${model.selected.size===1?"":"s"} to</strong><small>Boards with matching columns</small></div>${targets.map((t)=>`<button role="menuitem" data-action="apply-bulk-move" data-board="${this.attr(t.board.id)}" ${t.reason?`disabled title="${this.attr(t.reason)}"`:""}>${icon("board")}<span><strong>${this.escape(t.board.name)}</strong><small>${this.escape(t.reason||t.workspace.name)}</small></span></button>`).join("")||'<p class="popover-copy">There are no other boards to move to.</p>'}</div>`;
  }
  showBulkDeleteConfirm(count,files){
    this.overlay(`<form class="modal small-modal" data-action="confirm-bulk-delete"><div class="modal-head"><div><div class="eyebrow">Permanent deletion</div><h2>Delete ${count} records?</h2></div>${this.closeButton()}</div><p>They are removed from this board for everyone.${files>0?` Their ${files} attached file${files===1?"":"s"} will be deleted permanently.`:files<0?" Any files attached to them will be deleted permanently.":""} Undo can restore the records${files?" but not the files":""} until you leave the board.</p><p class="field-note">To keep them instead, use <strong>Archive</strong>: archived records can be restored at any time.</p><label class="full">Type <strong>DELETE</strong> to confirm<input name="confirm" autocomplete="off" required autofocus></label><div class="modal-actions"><button type="button" class="button secondary" data-action="close-overlay">Cancel</button><button class="button danger">Delete ${count} records</button></div></form>`);
  }
  skeletonRows(model,count=6){const cols=model.visibleColumns.length;return `<section class="data-region skeleton-region" aria-busy="true"><div class="group-title"><span class="skeleton skeleton-text" style="width:110px"></span></div><div class="table-wrap skeleton-table" role="status" aria-label="Loading records">${Array.from({length:count},(_,i)=>`<div class="skeleton-row">${Array.from({length:Math.min(cols,6)},(_,j)=>`<span class="skeleton skeleton-text" style="width:${[70,55,40,62,48,35][(i+j)%6]}%"></span>`).join("")}</div>`).join("")}</div><span class="sr-only">Loading records…</span></section>`;}
  showDensityMenu(model){document.querySelector("#overlay-root").innerHTML=`<div class="popover density-popover"><div class="popover-title"><strong>Table density</strong></div><button data-action="set-density" data-value="comfortable" class="${model.settings.density==="comfortable"?"selected":""}">Comfortable</button><button data-action="set-density" data-value="compact" class="${model.settings.density==="compact"?"selected":""}">Compact</button></div>`;}
  // T3: under 620 px the toolbar keeps New, Search, Filter, Sort and ⋯; Person, Hide and Group by are then the first items here
  // (.overflow-narrow, shown by CSS only on phones), with the same actions and the same state (avatars / counts) as their buttons.
  overflowNarrowItems(model){
    const hidden=model.board.columns.filter((c)=>!model.columnShown(c)).length,people=model.ownerColumn?(model.quickPeople||[]):[],count=(n)=>n?`<small class="tool-count" aria-hidden="true">${n}</small>`:"";
    return `${model.ownerColumn?`<button class="overflow-narrow" data-action="toolbar-menu" data-menu="people" aria-haspopup="menu" aria-label="Person${people.length?`, ${people.length} chosen`:""}">${icon("user")} Person${count(people.length)}</button>`:""}<button class="overflow-narrow" data-action="column-picker" aria-haspopup="dialog" aria-label="${hidden?`Hide columns, ${hidden} hidden`:"Hide columns"}">${icon("hide")} Hide${count(hidden)}</button><button class="overflow-narrow" data-action="toolbar-menu" data-menu="groupby" aria-haspopup="menu">${icon("group")} ${this.escape(model.groupByColumn?`Group: ${model.groupByColumn.label}`:"Group by")}</button><div class="overflow-narrow overflow-divider" role="presentation"></div>`;
  }
  showViewOverflow(model){document.querySelector("#overlay-root").innerHTML=`<div class="popover view-overflow">${this.overflowNarrowItems(model)}${model.storage?.canFilterOnServer&&model.features?.nativeForms?`<button data-action="form-menu" aria-haspopup="menu">${icon("list")} Forms</button>`:""}<button data-action="manage-columns">${icon("columns")} Columns</button><button data-action="density-menu">${icon("list")} Density</button><button data-action="import">${icon("import")} Import records</button><button data-action="export" ${model.rows.length?"":"disabled"}>${icon("export")} Export records</button><button data-action="views-menu">${icon("layout")} Views</button><button data-action="archived-view">${icon("archive")} Archived records</button><button data-action="manage-groups">${icon("group")} Manage groups</button><button data-action="undo" ${model.canUndo?"":"disabled"}>Undo last change</button><button data-action="clear-filters">Reset view</button></div>`;}
  closeOverlay() { const root=document.querySelector("#overlay-root"); if(root) { const secret=root.querySelector("#fabric-api-secret"); if(secret) { secret.value=""; secret.removeAttribute("value"); } this.exitGhost(root); root.innerHTML = ""; delete root.dataset.open; } }
  // action: true shows Undo (calls onUndo); {label, onClick} shows a custom action such as Retry.
  toast(message,action=false) {
    const toast=document.createElement("div");toast.className="toast";toast.setAttribute("role","status");toast.textContent=message;
    if(action){const button=document.createElement("button");button.type="button";button.textContent=action===true?"Undo":action.label;button.onclick=()=>{toast.remove();action===true?this.onUndo?.():action.onClick();};toast.append(button);}
    document.querySelector("#toast-region").append(toast);
    // Leaves with a short fade (immediately with reduced motion); an action button removes it at once.
    setTimeout(()=>{if(!toast.isConnected)return;if(this.reducedMotion())return toast.remove();toast.classList.add("is-leaving");setTimeout(()=>toast.remove(),180);},action?8000:3500);
    return toast;
  }
  // ---- Async UI helpers (Stage 8)
  renderLoading() {
    this.root.innerHTML=`<div class="app-skeleton" role="status" aria-live="polite" aria-busy="true"><aside class="sidebar skeleton-sidebar" aria-hidden="true"><div class="brand"><span class="brand-mark">J</span></div>${Array.from({length:5},(_,i)=>`<span class="skeleton skeleton-nav" style="width:${[70,55,62,48,58][i]}%"></span>`).join("")}</aside><main class="workspace"><header class="topbar" aria-hidden="true"><span class="skeleton skeleton-text" style="width:180px"></span></header><div class="home-content" aria-hidden="true"><span class="skeleton skeleton-title"></span><span class="skeleton skeleton-text" style="width:40%"></span><div class="skeleton-cards">${Array.from({length:4},()=>'<span class="skeleton skeleton-card"></span>').join("")}</div>${Array.from({length:4},()=>'<span class="skeleton skeleton-line"></span>').join("")}</div><p class="sr-only">Loading your workspace…</p></main></div>`;
  }
  // Busy state for a button running a pessimistic operation: disabled, spinner, same width, aria-busy.
  setBusy(button,busy) {
    if(!button)return;
    if(busy){button.dataset.previousMinWidth=button.style.minWidth;button.style.minWidth=button.offsetWidth+"px";button.disabled=true;button.setAttribute("aria-busy","true");button.classList.add("is-busy");}
    else{button.disabled=false;button.removeAttribute("aria-busy");button.classList.remove("is-busy");button.style.minWidth=button.dataset.previousMinWidth||"";delete button.dataset.previousMinWidth;}
  }
  // Shows an error inside the open dialog (falls back to a toast). The dialog stays open so the user can retry.
  showDialogError(message) {
    const panel=document.querySelector("#overlay-root .modal, #overlay-root .record-drawer, #overlay-root .settings-drawer, #overlay-root .popover");
    if(!panel){this.toast(message);return;}
    let box=panel.querySelector(".dialog-error");
    if(!box){box=document.createElement("p");box.className="dialog-error";box.setAttribute("role","alert");const actions=panel.querySelector(".modal-actions");actions?actions.before(box):panel.append(box);}
    box.textContent=message;
  }
  clearDialogError() { document.querySelector("#overlay-root .dialog-error")?.remove(); }

  date(value){if(!value)return "—";const key=String(value).slice(0,10);let text=DATE_CACHE.get(key);if(text===undefined){const d=new Date(key+"T00:00:00");text=Number.isNaN(d.getTime())?String(value):FORMATS.date.format(d);if(DATE_CACHE.size>2000)DATE_CACHE.clear();DATE_CACHE.set(key,text);}return text;}

  time(value) { return FORMATS.time.format(new Date(value)); }
  cap(value) { return value[0].toUpperCase()+value.slice(1); }
  // ---- Output helpers (Stage 5). Use the one that matches where the value lands:
  //   escape(v)    text content between tags
  //   attr(v)      a quoted attribute value (data-*, title, value, aria-*); null/undefined become ""
  //   safeHref(v)  a clickable URL: http, https, mailto and tel only; anything else returns "" (render as text)
  //   safeImage(v) an <img src>: only inline PNG/JPEG/WebP/GIF data URLs
  //   cssColor(v)  an inline colour: hex only, otherwise the fallback
  escape(value) { return String(value).replace(/[&<>'"]/g,(char)=>({"&":"&amp;","<":"&lt;",">":"&gt;","'":"&#39;",'"':"&quot;"}[char])); }
  attr(value) { return this.escape(value ?? ""); }
  safeHref(value,type="link") {
    const text=String(value??"").trim(); if(!text||text.length>2048)return "";
    // A stored "mailto:" / "tel:" prefix (kept as stored after a type change) is dropped first: never "mailto:mailto:".
    if(type==="email"){const address=text.replace(/^mailto:/i,"").trim();return /^[^\s@<>"'()]+@[^\s@<>"'()]+\.[^\s@<>"'()]+$/.test(address)?"mailto:"+address:"";}
    if(type==="phone"){const number=text.replace(/^tel:/i,"").trim();return /^\+?[0-9 ().-]{3,30}$/.test(number)?"tel:"+number.replace(/[^\d+]/g,""):"";}
    let url; try{url=new URL(text);}catch{return "";}
    return ["http:","https:","mailto:","tel:"].includes(url.protocol)?url.href:"";
  }
  // A stored link value naming a scheme that safeHref refuses (javascript:, data:, vbscript:, file:…), or carrying control
  // characters. Plain text without a scheme is just text, not flagged: "www.example.com", "Note: see drive", host:port
  // ("localhost:3000", "intranet:8080/x"), "Ref:123". Same reading as the server (validation/record-values.js): a "token:"
  // prefix is a scheme when it is a known dangerous scheme, "//" follows it, or the token has "+", "-" or "." and isn't
  // host:port.
  unsafeLink(value) {
    const text=String(value??"").trim(); if(!text)return false;
    // eslint-disable-next-line no-control-regex
    if(/[\u0000-\u001f\u007f]/.test(text))return true;
    const m=/^([a-z][a-z0-9+.-]*):/i.exec(text); if(!m)return false;
    const scheme=m[1].toLowerCase();
    if(["http","https","mailto","tel"].includes(scheme))return false;
    const dangerous=["javascript","vbscript","livescript","mocha","data","file","blob","about","filesystem","jar","view-source","wyciwyg","res","ms-its","mhtml","intent","chrome","chrome-extension","moz-extension","resource","ms-settings","ms-appinstaller","search-ms","shell","vnd.ms-office"];
    if(dangerous.includes(scheme)||scheme.includes("script")||scheme.startsWith("ms-"))return true;
    const rest=text.slice(m[0].length);
    if(rest.startsWith("//"))return true;
    if(/^\d{1,5}(?:[/?#]|$)/.test(rest)||/^\s/.test(rest))return false; // host:port, or "Note: see drive"
    return /[+.-]/.test(scheme);
  }
  safeImage(value) { const text=String(value??""); return /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(text)?text:""; }
  cssColor(value,fallback="#64748b") { const text=String(value??"").trim(); return /^#[0-9a-f]{3,8}$/i.test(text)?text:fallback; }
  showImportPreview(model,rows,mapping=null) {
    const headers=[...new Set(rows.flatMap(r=>Object.keys(r)))];
    const map=mapping||Object.fromEntries(model.board.columns.map(c=>[c.key,headers.find(h=>h.toLowerCase()===c.key.toLowerCase()||h.toLowerCase()===c.label.toLowerCase())||""]));
    const result=model.validateImport(rows,map);
    this.overlay(`<form class="modal import-modal" data-action="confirm-import-form"><div class="modal-head"><div><div class="eyebrow">2 · Preview & map / 3 · Validate</div><h2>Review your import</h2></div>${this.closeButton()}</div><p>${rows.length} rows found. ${result.valid.length} ready to import. ${result.issues.length} need review.</p><div class="import-mapping">${model.board.columns.filter(c=>!["files","connect","mirror"].includes(c.type)).map(c=>`<label>${this.escape(c.label)}${c.required?" *":""}<select name="${this.attr(c.key)}" data-action="import-mapping"><option value="">Use default / skip</option>${headers.map(h=>`<option value="${this.escape(h)}" ${map[c.key]===h?"selected":""}>${this.escape(h)}</option>`).join("")}</select></label>`).join("")}</div>${(()=>{const skip=model.board.columns.filter(c=>["files","connect","mirror"].includes(c.type));if(!skip.length)return "";
      // FU-O2-CONNECT: say what to do instead, only where it works now. When it works for some of the columns of a type, they are named.
      const advice=(type,usable,all,some)=>{const of=skip.filter(c=>c.type===type),ok=of.filter(usable);return ok.length?ok.length===of.length?all:some(ok.map(c=>this.escape(c.label)).join(", ")):"";};
      const how=[advice("files",()=>model.filesAvailable(),"add files by uploading",()=>""),advice("connect",c=>model.linkPickerUsable(c),"link records with the link picker",names=>`link records with the link picker in ${names}`),advice("mirror",c=>model.mirrorFillsFromLinks(c),"mirrored values fill in from the links",names=>`mirrored values fill in from the links in ${names}`)].filter(Boolean);
      return `<p class="import-note">Not imported: ${skip.map(c=>this.escape(c.label)).join(", ")}.${how.length?` After importing, ${how.join("; ")}.`:""}</p>`;})()}<div class="import-preview table-wrap"><table><thead><tr>${headers.map(h=>`<th>${this.escape(h)}</th>`).join("")}</tr></thead><tbody>${rows.slice(0,5).map(r=>`<tr>${headers.map(h=>`<td>${this.escape(r[h]??"")}</td>`).join("")}</tr>`).join("")}</tbody></table></div><small>Previewing the first ${Math.min(rows.length,5)} rows.</small>${result.issues.length?`<details open class="import-issues"><summary>${result.issues.length} rows will be skipped — review issues</summary>${result.issues.slice(0,30).map(i=>`<p>Row ${i.row}: ${this.escape(i.reason)}</p>`).join("")}</details>`:""}<div class="modal-actions"><button type="button" class="button secondary" data-action="import">Back</button><button class="button primary" ${result.valid.length?"":"disabled"}>Import ${result.valid.length} records</button></div></form>`);
  }
  // T3 Sort: up to BoardModel.SORT_LEVELS levels ("Sort by", then "then by"), anchored under Sort (a bottom sheet under 640 px),
  // with a draft that applies with Apply; Cancel, Escape or a click outside leave the sort as it was. The first level keeps the
  // field names key / direction (older scripts and tests); later levels are key_1 / direction_1 … On Main Table the sort lasts
  // for this session; it never changes the board's own order (manualOrder), which only reordering rows sets.
  showSort(model,draft,{error="",anchor=null}={}){
    const cols=model.sortableColumns,max=BoardModel.SORT_LEVELS,levels=draft||[];
    const opt=(v,t,cur)=>`<option value="${this.attr(v)}" ${String(v)===String(cur)?"selected":""}>${this.escape(t)}</option>`;
    const level=(s,i)=>`<div class="sort-level" data-index="${i}"><span class="sort-level-label">${i?"then by":"Sort by"}</span><select name="${i?`key_${i}`:"key"}" aria-label="Sort level ${i+1}: column">${cols.map((c)=>opt(c.key,c.label||c.key,s.key)).join("")}</select><select name="${i?`direction_${i}`:"direction"}" aria-label="Sort level ${i+1}: direction">${opt("asc","Ascending",s.dir)}${opt("desc","Descending",s.dir)}</select><span class="sort-level-moves">${i?`<button type="button" class="icon-button" data-action="sort-move-level" data-index="${i}" data-step="-1" aria-label="Move sort level ${i+1} up">↑</button>`:""}</span><button type="button" class="icon-button" data-action="sort-remove-level" data-index="${i}" aria-label="Remove sort level ${i+1}">${icon("close")}</button></div>`;
    const canSave=Boolean(model.activeView&&model.canManageView(model.activeView)),full=levels.length>=max||levels.length>=cols.length;
    const note=model.activeView?(canSave?"Save sort to this view keeps this sort (only the sort) for everyone who opens the view.":"You can't save this view; the sort lasts until you leave it."):"On Main Table this sort lasts for this session. It never changes the board's own row order.";
    const body=`<div class="modal-head"><div><div class="eyebrow">${this.escape(model.activeView?.name||"Main Table")}</div><h2>Sort</h2></div>${this.closeButton()}</div>
      <div class="sort-levels">${levels.length?levels.map(level).join(""):`<p class="menu-note">No sort: records show in the board's order.</p>`}</div>
      <div class="sort-panel-row"><button type="button" class="button secondary small" data-action="sort-add-level"${full?` disabled title="A sort can have at most ${max} levels"`:""}>${icon("plus")} Add sort level</button><small class="sort-level-count menu-note" aria-live="polite">${levels.length} of ${max} levels</small></div>
      ${error?`<p class="field-error" role="alert">${this.escape(error)}</p>`:""}
      <p class="menu-note">${this.escape(note)}</p>
      <div class="modal-actions sort-panel-footer"><button type="button" class="button secondary small" data-action="sort-clear" ${model.sortLevels.length||levels.length?"":"disabled"}>Clear sort</button>${canSave?`<button type="button" class="button secondary small" data-action="sort-save">Save sort to this view</button>`:""}<span class="modal-spacer"></span><button type="button" class="button secondary" data-action="close-overlay">Cancel</button><button class="button primary" type="submit">Apply</button></div>`;
    const open=document.querySelector("#overlay-root .sort-panel");
    if(open){open.innerHTML=body;this.placeFilterPanel(open,anchor,"[data-action=sort]");return;}
    this.overlay(`<form class="modal sort-panel" data-action="sort-form" aria-label="Sort">${body}</form>`,"filter-overlay");
    this.placeFilterPanel(document.querySelector("#overlay-root .sort-panel"),anchor,"[data-action=sort]");
  }
  // The draft as the form shows it: [{ key, dir }] in level order.
  readSortForm(form){return [...(form?.querySelectorAll(".sort-level")||[])].map((row,i)=>({key:row.querySelector(`select[name="${i?`key_${i}`:"key"}"]`)?.value||"",dir:row.querySelector(`select[name="${i?`direction_${i}`:"direction"}"]`)?.value==="asc"?"asc":"desc"}));}
  showShortcuts() {
    if (this.keyboard) { this.keyboard.showHelp(); return; } // the registry's list (KeyboardShortcuts.js)
    this.overlay(`<div class="modal small-modal"><div class="modal-head"><h2>Keyboard shortcuts</h2>${this.closeButton()}</div><div class="shortcut-list">${[["Search and commands","Ctrl / ⌘ K"],["Toggle sidebar","Ctrl / ⌘ B"],["Focus record search","/"],["Create a record","N"],["Edit the focused cell","Enter or start typing"],["Save a cell edit","Enter"],["Cancel a cell edit / close a panel","Esc"],["Next / previous cell","Tab / Shift Tab"],["Move between cells","Arrow keys"],["Reorder a focused row","Alt ↑ / ↓"],["Collapse all groups on the board","Ctrl / ⌘ G"],["Show this reference","?"]].map(([t,k])=>`<div><span>${t}</span><kbd>${k}</kbd></div>`).join("")}</div><p>Letter shortcuts are inactive while you type.</p></div>`);
  }
  overlay(html,className="") { document.querySelector("#overlay-root").innerHTML=`<div class="overlay ${className}" data-action="close-overlay">${html}</div>`; }
  closeButton(){return `<button type="button" class="icon-button" data-action="close-overlay" aria-label="Close">${icon("close")}</button>`;}
  relative(value){const seconds=Math.max(0,(Date.now()-new Date(value))/1000);if(!Number.isFinite(seconds))return "No recent activity";if(seconds<60)return "just now";if(seconds<3600)return Math.floor(seconds/60)+" min ago";if(seconds<86400)return Math.floor(seconds/3600)+" hr ago";if(seconds<604800)return Math.floor(seconds/86400)+" days ago";return this.time(value);}
  // T1: one chip per condition the quick controls can remove (the top level of the filter), then "+ N advanced conditions"
  // for what only the advanced panel shows (groups, or conditions joined by "any of these"). Nothing is dropped from view.
  filterChips(model){
    const q=model.quickProjection||{rules:[],advanced:0,readOnly:false}, chip=(key,html,extra="")=>`<button type="button" class="filter-chip" data-action="remove-filter" data-key="${key}"${extra} aria-description="Remove this filter">${html} ${icon("close")}</button>`;
    const parts=[
      model.query?chip("query",`Search: ${this.escape(model.query)}`):"",
      model.status!=="All"?chip("status",`Status: ${this.escape(model.status)}`):"",
      model.personFilter&&model.ownerColumn?chip("personFilter",`Person: ${this.escape(model.personLabel?.(model.personFilter)||model.personFilter)}`):"",
      model.quickFilter!=="all"?chip("quickFilter",({mine:"My records",due:"Due soon",recent:"Recently updated"})[model.quickFilter]||this.escape(model.quickFilter)):"",
      model.columnFilter?chip("columnFilter",this.escape(this.filterSummary(model))):"",
      ...q.rules.map((r,i)=>chip("rule",this.filterRuleText(model,r),` data-index="${i}"`)),
      ...(q.groups||[]).map((g)=>chip("group",this.filterNodeText(model,g.node,true),` data-index="${g.index}"`)),
      q.advanced?`<button type="button" class="filter-chip filter-chip-advanced" data-action="view-filter">${q.readOnly?`${q.advanced} condition${q.advanced===1?"":"s"} (any of these)`:`+ ${q.advanced} advanced condition${q.advanced===1?"":"s"}`} · Edit in advanced</button>`:""
    ].filter(Boolean);
    return `<div class="filter-chips">${parts.join("")}${parts.length?'<button type="button" class="clear-chip" data-action="clear-all-filters">Clear all</button>':""}</div>`;
  }

}
window.AppView = AppView;
