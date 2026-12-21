class AppController {
  constructor(root) {
    this.root = root; this.auth = new AuthModel(); this.model = new BoardModel(); this.view = new AppView(root);this.view.onUndo=()=>{if(this.busy)return;const label=this.model.undo();this.update();this.view.toast(label);};
    this.view.boardLinks = this.boardLinksEnabled; window.addEventListener("popstate", (event) => this.onBoardHistory(event));
    window.JarcBuildCheck?.setUnsavedCheck?.(() => this.unsavedWork()); // "Reload" on the update notice asks first (BuildCheck.js)
    this.integrations = typeof IntegrationsPanel === "function" ? new IntegrationsPanel(this) : null; this.view.integrations = this.integrations;
    this.health = typeof SystemHealthPanel === "function" ? new SystemHealthPanel(this) : null; this.view.healthPanel = this.health;
    this.fabric = typeof FabricDataPanel === "function" ? new FabricDataPanel(this) : null; this.view.fabricPanel = this.fabric; // Fabric Data (FabricDataPanel.js)
    this.employees = typeof EmployeesPanel === "function" && typeof FabricExplorer === "function" ? new EmployeesPanel(this) : null; this.view.employeesPanel = this.employees; // People directory (EmployeesPanel.js)
    this.accounts = typeof AccountsPanel === "function" ? new AccountsPanel(this) : null; this.view.accountsPanel = this.accounts;
    this.apiTokens = typeof ApiTokensPanel === "function" ? new ApiTokensPanel(this) : null; this.view.apiTokensPanel = this.apiTokens;
    this.groupActions = typeof BoardGroupActions === "function" ? new BoardGroupActions(this) : null;
    this.quickFilters = typeof QuickFilters === "function" && typeof FilterValues !== "undefined" ? new QuickFilters(this) : null; this.view.quickFilters = this.quickFilters; // T2 Quick filters panel
    this.appearance = typeof AppearanceActions === "function" ? new AppearanceActions(this) : null;
    this.comments = typeof CommentsPanel === "function" ? new CommentsPanel(this) : null;
    this.forms = typeof FormsPanel === "function" ? new FormsPanel(this) : null;
    this.conversionPanel = typeof ConversionPanel === "function" ? new ConversionPanel(this) : null; // column type changes through the server's engine (G4)
    this.imports = typeof ImportPanel === "function" ? new ImportPanel(this) : null;
    window.addEventListener("jarc-import-open", () => { if (this.imports?.enabled) this.imports.fillList(); });
    // An import finished: the same reload as a colleague's change arriving.
    window.addEventListener("jarc-board-changed", (event) => { const boardId = event.detail?.boardId; if (!boardId || !this.model.storage?.canFilterOnServer) return; (this.remoteQueue ??= []).push({ action: "board.updated", boardId: this.model.serverId(boardId), workspaceId: this.model.serverId(this.model.workspace?.id) }); this.processRemote(); });
    this.view.onRecordDrawer = (row) => this.comments?.open(row.id);
    this.command = typeof CommandCenter === "function" ? new CommandCenter(this) : null;
    // App modules (AppModules.js): the view asks the controller which module is open and where "Back to …" goes.
    this.view.moduleController = this; this.view.moduleExitLabel = () => this.moduleReturnLabel();
    // Search needs JARC's data: started from a module's own link, it loads first (loadJarc), then opens as usual.
    if (this.command) { const open = this.command.open.bind(this.command); this.command.open = (query = "") => { if (this.shellOnly) { this.loadJarc().then((ok) => { if (ok) { this.update(); open(query); } }); return; } open(query); }; }
    root.addEventListener("click", (event) => this.guard(()=>this.onClick(event)));
    root.addEventListener("input", (event) => this.onInput(event));
    // Advanced filters: a date box typed only in part fires no input event (its value stays ""), so its row is also checked as
    // keys are released and when it loses the focus.
    for (const type of ["keyup", "focusout"]) root.addEventListener(type, (event) => { if (event.target.matches?.('.view-filter-rule input[type="date"]')) this.syncDateRow(event.target); });
    root.addEventListener("change", (event) => this.guard(()=>this.onChange(event)));
    root.addEventListener("submit", (event) => { if(this.busy)event.preventDefault(); this.guard(()=>this.onSubmit(event)); }); // never a native submit, even while busy
    root.addEventListener("pointerdown", () => this.auth.touch());
    for (const type of ["dragover", "dragleave", "drop"]) root.addEventListener(type, (event) => this.onFileDrag(event));
    // A cell range ends when focus moves to a cell outside it (click, Tab, plain arrows).
    root.addEventListener("focusin", (event) => { if (this.cellRange && !this.extendingRange && event.target.classList?.contains("cell-display") && !event.target.closest("td")?.classList.contains("cell-in-range")) this.clearRange(); });
    document.addEventListener("copy", (event) => this.onCopy(event));
    document.addEventListener("paste", (event) => this.onPaste(event));
    document.addEventListener("cut", (event) => this.onCut(event));
    // Keyboard shortcuts: one registry (KeyboardShortcuts.js), its help list, and Quick search (Ctrl/⌘ + B).
    this.shortcuts = typeof KeyboardShortcuts === "function" ? new KeyboardShortcuts(this) : null; this.view.keyboard = this.shortcuts;
    this.quickSearch = typeof QuickSearch === "function" ? new QuickSearch(this) : null;
    if (this.quickSearch) { const open = this.quickSearch.open.bind(this.quickSearch); this.quickSearch.open = (...args) => { if (this.shellOnly) { this.loadJarc().then((ok) => { if (ok) { this.update(); open(...args); } }); return; } return open(...args); }; }
    window.addEventListener("resize", () => { cancelAnimationFrame(this.fitFrame); this.fitFrame = requestAnimationFrame(() => this.view.fitBoard()); });
    this.uploads = new Map(); this.filesConfirm = null; this.filesNotice = null; this.freshFiles = new Set(); this.fileSeq = new Map();
    root.addEventListener("keyup", (event) => { if (event.target.dataset?.action === "password-input") { const warning=document.querySelector("#caps-warning"); if(warning) warning.hidden=!event.getModifierState("CapsLock"); } });
    document.addEventListener("keydown", (event) => this.onKeydown(event));
    root.addEventListener("keydown",()=>this.auth.touch());
    setInterval(() => { if (this.ready && this.auth.checkTimeout()) this.update(); }, 30000);
    setInterval(()=>{if(this.auth.authenticated)return;const button=this.root.querySelector('.login-submit');if(!button)return;const seconds=this.auth.lockSeconds;button.disabled=seconds>0;const label=button.querySelector('span');if(label)label.textContent=seconds?'Try again in '+seconds+'s':this.auth.lockedScreen?'Unlock workspace':'Sign in';},1000);
    this.setupNavDrawer();
    this.start();
    root.addEventListener("focusin",e=>{if(e.target.matches('input,textarea,select'))e.target.dataset.beforeEdit=e.target.value;});
    root.addEventListener("contextmenu",e=>this.onContextMenu(e));
    root.addEventListener("pointerdown",e=>this.startResize(e));
    root.addEventListener("pointerdown",e=>this.startRowDrag(e));
    root.addEventListener("pointerdown",e=>this.startColumnDrag(e));
    // Leaving a cell editor saves it (Esc cancels first); leaving an empty draft row discards it.
    root.addEventListener("focusout",e=>{const a=e.target.dataset?.action;if(a==="cell-input")this.commitCell(e.target,"none");else if(a==="draft-input")this.commitDraft(e.target);});
    // A refresh held back while someone typed (a colleague's change, a board's saved copy replaced by the server's) is drawn as
    // soon as they leave the field — unless they moved straight into another one (refreshWhenIdle checks again).
    root.addEventListener("focusout",e=>{if(this.pendingRefresh&&e.target.matches?.('input:not([type="checkbox"]),textarea,select'))setTimeout(()=>this.flushRefresh(),0);});
    document.addEventListener("pointerdown",e=>{const overlay=this.root.querySelector('#overlay-root');if(overlay?.querySelector('.popover,.profile-popover')&&!overlay.contains(e.target)&&!e.target.closest('[data-action]'))this.view.closeOverlay();});
    window.addEventListener("jarc-save",()=>{this.saveFeedback();this.redrawLockNote();});window.addEventListener("jarc-session-expired",()=>{if(this.entra&&!this.entraGate)this.showEntraGate("expired");});window.addEventListener("jarc-access-denied",()=>{if(this.entra){if(typeof BoardCache==="function")BoardCache.clearAll();this.showEntraGate("denied");}});window.addEventListener("jarc-reauth-required",()=>this.offerReauth());
    // A board's saved copy asks to be checked: revalidateBoard. Saves that change shared data are counted by the model
    // (dataSaves) from the start, so a check made before live updates connect is protected too.
    this.model.refreshFailed = new Set(); // boards showing their saved copy whose check failed (server IDs): Retry is offered
    window.addEventListener("jarc-related", (event) => this.patchRelationCells(event.detail?.boardId));
    window.addEventListener("jarc-board-revalidate", (event) => this.revalidateBoard(event.detail?.boardId, { copy: true }));window.addEventListener("jarc-account-pending",()=>{if(this.entra)this.showEntraGate("pending");});window.addEventListener("jarc-board-status",()=>this.refreshWhenIdle());window.addEventListener("jarc-server-view",(e)=>this.renderServerView(e.detail?.groups||null));this.root.addEventListener("scroll",()=>this.scheduleVirtual(),true);window.addEventListener("jarc-ids-changed",()=>{this.patchRecordIds();this.refreshWhenIdle();});window.addEventListener("jarc-rollback",(event)=>this.onRollback(event.detail));window.addEventListener("jarc-kept-edits",(event)=>this.onKeptEdits(event.detail));window.addEventListener("jarc-connection",(event)=>{this.saveFeedback();if(event.detail==="online")this.afterReconnect();});window.addEventListener("jarc-save",(event)=>{if(event.detail==="saved")this.autoRetries=0;});if(this.model.storage)this.model.storage.checkAllowed=()=>this.signedIn;window.addEventListener("online",()=>this.saveFeedback());window.addEventListener("offline",()=>this.saveFeedback());
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change',()=>this.view.applyDisplay(this.model));
    // Printing a long board prints all of its records in this view (search, filters and collapsed groups as on screen),
    // not only the rows drawn near the viewport: the board is drawn in full for the print, then as before.
    window.addEventListener("beforeprint",()=>{if(this.signedIn&&this.model.screen==="board"&&this.view.virtual&&!this.view.printAll){this.view.printAll=true;this.update();this.watchPrintEnd();}});
    window.addEventListener("afterprint",()=>this.endPrintAll());
    // The app's own hover text is only for text that is cut short: a button whose explicit data-tooltip names what its visible
    // words show truncated (a long workspace, board or group name). Ordinary action controls (icon-only ones included) show
    // their hover state and no text bubble; their names stay in aria-label or visible text. The aria-label is never shown as
    // hover text, and a button with a native title is left to the browser.
    root.addEventListener("pointerover",e=>{
      // data-no-hint: an ordinary action that never gets hover text, whatever its label shows (Hide).
      const target=e.target.closest('button');if(!target||target.hasAttribute("title")||target.hasAttribute("data-no-hint"))return;
      const label=target.dataset.tooltip;if(!label)return;
      // Only what is seen: letters (a count badge or a symbol is not cut-short text), leaving out text for screen readers
      // (.sr-only, .visually-hidden). Text that is hidden altogether (a collapsed sidebar) is not truncated: no bubble.
      let seen=target.innerText||"";for(const h of target.querySelectorAll(".sr-only,.visually-hidden"))seen=seen.replace(h.innerText||h.textContent||"","");
      if(!/\p{L}/u.test(seen))return;
      if(![target,...target.querySelectorAll("*")].some((el)=>el.scrollWidth>el.clientWidth+1))return;
      clearTimeout(this.tooltipTimer);document.querySelector('.ui-tooltip')?.remove();
      this.tooltipTimer=setTimeout(()=>{if(!target.isConnected)return;const r=target.getBoundingClientRect();const tip=document.createElement('div');tip.className='ui-tooltip';tip.textContent=label;tip.setAttribute('role','tooltip');document.body.append(tip);tip.style.left=Math.max(8,Math.min(r.left,innerWidth-tip.offsetWidth-8))+'px';tip.style.top=Math.min(innerHeight-tip.offsetHeight-8,r.bottom+7)+'px';},450);
    });
    root.addEventListener("pointerout",()=>{clearTimeout(this.tooltipTimer);document.querySelector('.ui-tooltip')?.remove();});
    this.overlayObserver=new MutationObserver(()=>this.enhanceOverlay());this.overlayObserver.observe(root,{childList:true,subtree:true});
    // While a window is open the page behind it is aria-hidden (see enhanceOverlay): focus that reaches the page anyway
    // (a script, a re-render) goes straight back into the window, to the control used last there or its first control.
    document.addEventListener("focusin",(event)=>{const shell=this.root.querySelector(".app-shell"),overlay=this.root.querySelector("#overlay-root");if(!overlay)return;if(overlay.contains(event.target)){this.windowFocus=event.target;return;}if(shell?.getAttribute("aria-hidden")!=="true"||!overlay.children.length||!shell.contains(event.target))return;const back=this.windowFocus?.isConnected&&overlay.contains(this.windowFocus)?this.windowFocus:overlay.querySelector('button:not(:disabled),input:not([type="hidden"]):not(:disabled),textarea,select,[tabindex="0"]');back?.focus();});
    // A refresh that waited for a dialog runs once it's closed, unless closing it opened another (a search result opens its record): drawing now would remove that one, so it waits for that one too.
    // A window that names its opener by focus key (data-return-focus-key: Fabric's saved-filter dialogs, whose opener is redrawn
    // while they are open) gets focus back there when no opener element was kept (overlayReturnFocus is only set for board windows).
    // Connect on: the record drawer gains the "Linked from" panel once the server answers (C3.1-5 backlinks).
    const originalRecordForm=this.view.showRecordForm.bind(this.view);this.view.showRecordForm=(model,row,...rest)=>{const out=originalRecordForm(model,row,...rest);if(row)this.loadBacklinks(row);return out;};
    const originalClose=this.view.closeOverlay.bind(this.view);this.view.closeOverlay=()=>{const backKey=document.querySelector("#overlay-root [data-return-focus-key]")?.dataset.returnFocusKey||"";originalClose();if(this.pendingRefresh){this.pendingRefresh=false;Promise.resolve().then(()=>{if(document.querySelector("#overlay-root")?.children.length){this.pendingRefresh=true;return;}this.update();});}this.boardMenuWorkspace=null;this.root.querySelector(".app-shell")?.removeAttribute("aria-hidden");if(!this.overlayReturnFocus?.isConnected&&/^[A-Za-z0-9_-]{1,100}$/.test(backKey))document.querySelector('[data-focus-key="'+backKey+'"]')?.focus?.();else this.overlayReturnFocus?.focus?.();this.overlayReturnFocus=null;};
    if (window.jarcStorage.getPreference("navCollapsed")==="1") document.body.classList.add("nav-collapsed");
    if (window.jarcStorage.getPreference("workspaceSectionCollapsed")==="1") document.body.classList.add("workspace-section-collapsed");
  }
  // Loads stored data before anything data-dependent renders. Loading screen first; failures show the recovery screen
  // with an in-place Retry (no page reload needed).
  async start() {
    // Until the server confirms a session again, nothing personal is shown (neutral JARC Light while loading).
    this.ready = false; this.view.preAuth = true; this.view.appearanceOwner = null; this.view.applyNeutralAppearance?.(); this.view.renderLoading();
    // Resource mode with Microsoft Entra ID (server AUTH_MODE=entra): a JARC server session (Microsoft sign-in) FIRST; no
    // protected data is requested before that. Other modes keep the temporary sign-in (AuthModel).
    // Connect: the server removed stored links to records that no longer exist (droppedLinks): say so, never silently.
    if (this.model.storage.adapter.mode === "resource") this.model.storage.adapter.onDroppedLinks = (n) => this.view.toast(`${n} link${n === 1 ? "" : "s"} to deleted records ${n === 1 ? "was" : "were"} removed`);
    // Connect on, server move: links between the moved records in a column linking the source board can't be kept (review 32 M-1).
    if (this.model.storage.adapter.mode === "resource") this.model.storage.adapter.onMovedTogetherLinks = (n) => this.view.toast(`${n} link${n === 1 ? "" : "s"} between the moved records ${n === 1 ? "was" : "were"} removed: the column links the original board, and those records left it`);
    // Connect on: a delete or move took links out of other records (counted only on boards this person can view; no names).
    if (this.model.storage.adapter.mode === "resource") this.model.storage.adapter.onLinksRemoved = (n) => this.view.toast(n === 1 ? "1 link removed from other records" : `${n} links removed from other records`);
    if (this.model.storage.adapter.mode === "resource" && typeof EntraAuth !== "undefined") {
      let signIn;
      try { signIn = await EntraAuth.prepare(this.model.storage.adapter); }
      catch (error) { renderStartupRecovery(this.root, error, () => this.start()); return; }
      if (signIn.mode === "entra") {
        this.entra = signIn.entra;
        // Pending (Account Management enforced): the configured administrator may claim the first Super Admin role here.
        if (signIn.state === "pending") this.model.permissions = { accountManagement: signIn.me?.accountManagement || null, account: signIn.me?.account || null };
        // A refused account: every board copy saved in this browser goes. Other gates (signed out, expired) keep them for this
        // person; whoever signs in next only ever reads their own, after the others are deleted (BoardCache.prepare).
        if (signIn.state === "denied" && typeof BoardCache === "function") BoardCache.clearAll();
        if (signIn.state !== "signed-in") {
          // (No pop-up preparation while an automatic sign-in starts: both would ask the server for the nonce.)
          this.showEntraGate(signIn.state, { claim: Boolean(signIn.me?.accountManagement?.canClaimSuperAdmin), ...(signIn.autoSignIn ? { prepare: false } : {}) });
          // Opened from OneJarc (?sso=1) without a JARC session: go straight to Microsoft, which already knows the person.
          if (signIn.autoSignIn) this.entraSignIn({ auto: true, ...signIn.autoSignIn });
          return;
        }
        this.auth = new EntraSession(signIn.entra, signIn.me);
        // Saved copies of boards (BoardCache): only now that the server has confirmed who this is, and only theirs.
        this.boardCache = typeof BoardCache === "function" ? BoardCache.forScope(signIn.me?.user?.id) : null;
        this.model.storage.adapter.useCache?.(this.boardCache); this.boardCache?.prepare();
        // The server confirmed who this is: their own last appearance can show while their data loads (never before).
        this.view.appearanceOwner = this.auth.userId || null; this.view.applyOwnerAppearance?.(this.view.appearanceOwner);
        // From the server (shown in Settings); the server alone decides what is allowed.
        this.model.permissions = { accessPolicy: signIn.me?.accessPolicy, betaOpenEditing: Boolean(signIn.me?.betaOpenEditing), canCreateWorkspaces: Boolean(signIn.me?.canCreateWorkspaces), account: signIn.me?.account || null, accountManagement: signIn.me?.accountManagement || null };
        this.accounts && (this.accounts.items = null);
      }
    }
    this.loadStartedAt = new Date().toISOString(); // live updates replay anything saved while loading
    // A direct app-module link (/fabric/…) for someone who may open it: the module starts on its own (session, /features and this
    // browser's own per-person settings only). Workspaces, boards, records, people, the activity feed and live updates load
    // when the person goes back to JARC (loadJarc). Every other address starts exactly as before.
    const moduleLink = this.boardLinksEnabled && typeof AppModules === "function" && typeof this.model.storage.adapter.readUserState === "function" ? AppModules.forPath(window.location.pathname) : null;
    try {
      if (moduleLink) await this.model.loadFeatures();
      if (moduleLink && AppModules.isVisible(moduleLink, this)) this.startShellOnly();
      else { await this.model.init({ prefetch: !(this.boardLinksEnabled && AppController.boardIdInPath(window.location.pathname) !== undefined) }); if (!moduleLink) await this.model.loadFeatures(); }
    }
    catch (error) {
      if (this.startFailed(error)) return;
      renderStartupRecovery(this.root, error, () => this.start()); return;
    }
    this.syncEntraProfile();
    // Sidebar choices are saved per account, and the account is only known now: read them again (the first read, at startup,
    // couldn't find a signed-in person's choice, so a collapsed sidebar used to reopen after every reload).
    document.body.classList.toggle("nav-collapsed", window.jarcStorage.getPreference("navCollapsed")==="1");
    document.body.classList.toggle("workspace-section-collapsed", window.jarcStorage.getPreference("workspaceSectionCollapsed")==="1");
    // A direct board link (/boards/{id}, kept through Microsoft sign-in by EntraAuth): open that board before anything is drawn,
    // so the default screen never shows first. The board list is complete by now (only boards this person may see).
    if (this.model.screen === "fabric" && !this.fabric?.visible) this.model.screen = "home"; // a saved Fabric screen, no longer permitted
    // A saved People directory screen, no longer permitted (a direct /admin/employees link still shows its no-access state).
    if (this.model.screen === "employees" && !this.employees?.visible && !(typeof EmployeesPanel === "function" && EmployeesPanel.parsePath(window.location.pathname))) this.model.screen = "home";
    this.applyBoardUrl(); this.boardUrlStart = true;
    this.root.onclick = null; this.ready = true; this.update(); this.integrations?.afterStart(); this.appearance?.afterStart();
    if (!this.shellOnly) this.startBackground();
  }
  // What the app keeps current in the background once JARC's data is loaded (at start-up, or after loadJarc).
  // FU-AUTH-POLL: only while someone is signed in (no gate, not locked). An ended session stops it (stopBackground) and only a
  // successful sign-in starts it again (syncBackground): an expired tab never keeps polling the server into 401s.
  startBackground() {
    this.backgroundWanted = true;
    if (!this.signedIn) return; // the temporary sign-in's screen is showing: starts once someone signs in (syncBackground)
    this.backgroundOn = true;
    this.resumeReconnect(); // PE-2: the offline checks start again if the app is still offline
    this.loadPeople(); this.loadFeed(); this.startLive(); this.startBoardRefresh();
    if (!this.feedTimer && this.model.storage.adapter.loadActivityFeed) this.feedTimer = setInterval(() => { if (this.ready && this.signedIn && document.visibilityState === "visible") this.loadFeed(); }, 60000);
    if (this.conversionPanel?.track) this.conversionPanel.schedule(); // a conversion followed before the lock
  }
  // The session ended (a sign-in gate, the idle lock, Lock or Sign out): every background poll stops at once. Nothing is
  // retried and nothing re-authenticates by itself; the sign-in screen the app already uses is what's shown.
  // Safe to call at any time (also from a Fabric-only start, where only some of these ever ran).
  stopBackground() {
    this.imports?.ensureTracker(); // stops the import-progress tracker (it runs only while signed in)
    clearTimeout(this.conversionPanel?.timer); clearTimeout(this.integrations?.timer); clearTimeout(this.integrations?.midTimer); clearTimeout(this.health?.timer);
    this.stopReconnect(); // PE-2's offline checks (only clears their timer: safe to repeat, never drops a pending save)
    if (!this.backgroundOn) return; // the feed, live updates and board refresh were never started (or already stopped)
    this.backgroundOn = false;
    clearInterval(this.feedTimer); this.feedTimer = null; clearTimeout(this.feedTimerSoon);
    clearInterval(this.boardRefreshTimer); this.boardRefreshTimer = null;
    this.stopLive();
  }
  // Called whenever the screen is drawn: stops the polling once nobody is signed in, and starts it again after a sign-in.
  syncBackground() {
    if (!this.signedIn) this.stopBackground();
    else if (this.backgroundWanted && !this.backgroundOn && this.ready && !this.shellOnly) this.startBackground();
  }
  // A start-up (or loadJarc) failure that ends the session shows its sign-in gate. Returns whether it did.
  startFailed(error) {
    if (this.entra && error?.code === StorageError.CODES.UNAUTHENTICATED) { this.showEntraGate("expired"); return true; }
    if (this.entra && error?.code === StorageError.CODES.ACCOUNT_DISABLED) { this.showEntraGate("denied"); return true; }
    if (this.entra && error?.code === StorageError.CODES.ACCOUNT_PENDING) { this.showEntraGate("pending"); return true; }
    return false;
  }
  // The profile shows the Microsoft account's name and email (kept in this browser, per account).
  syncEntraProfile() {
    if (this.entra) {
      const accountRole = { SUPER_ADMIN: "Super Admin", ADMIN: "Admin", EDITOR: "Editor", VIEWER: "Viewer" }[this.model.permissions?.account?.role];
      const role = accountRole && this.model.permissions?.accountManagement?.enforced ? `JARC ${accountRole}` : this.auth.isSystemAdmin ? "JARC administrator" : this.auth.sharedAccess ? "JARC employee · shared access" : "Microsoft work account";
      if (this.model.profile.name !== this.auth.username || this.model.profile.email !== this.auth.email || this.model.profile.role !== role) this.model.updateProfile({ name: this.auth.username, email: this.auth.email, role });
    }
    if (this.entra && this.auth.userId) this.model.me = `user:${this.auth.userId}`;
  }

  // ---- App modules (AppModules.js): a module started from its own link, without JARC's data ----------------------------
  // Only this browser's per-person settings (appearance, profile, notifications) are read, from the device: no request. The
  // model holds no workspaces meanwhile, so nothing of the person's per-user state is saved (BoardModel.save keeps it in
  // memory, shellDirty); loadJarc merges what changed meanwhile (a theme picked in the header) and saves it then.
  static SHELL_USER_FIELDS = ["settings", "profile", "notifications", "feedSeenAt"];
  startShellOnly() {
    let stored = {};
    try { stored = this.model.storage.adapter.readUserState() || {}; } catch { stored = {}; }
    const user = Object.fromEntries(AppController.SHELL_USER_FIELDS.filter((k) => stored[k] !== undefined).map((k) => [k, stored[k]]));
    this.model.applyState({ ...user, workspaces: [] });
    this.model.markPersisted();
    this.model.shellOnly = true; this.model.shellDirty = false; this.shellOnly = true;
  }
  // JARC's own data (workspaces, board lists, the open board's records, people, feed, live updates), loaded once when the person
  // leaves the module or uses something that needs it (Command Center, Quick search, Settings, a board link). Resolves when done.
  loadJarc({ prefetch = true } = {}) {
    if (!this.shellOnly) return Promise.resolve(true);
    if (this.jarcLoading) return this.jarcLoading;
    this.root.querySelector(".app-shell")?.setAttribute("aria-busy", "true");
    this.jarcLoading = (async () => {
      const m = this.model, screen = m.screen;
      this.loadStartedAt = new Date().toISOString(); // live updates replay anything saved while loading
      // Still shell-only while loading: a save meanwhile (a theme picked, preferences arriving) stays in memory instead of
      // writing this model's empty workspace list over the stored per-user state.
      try { await m.init({ prefetch }); }
      catch (error) {
        this.jarcLoading = null; this.root.querySelector(".app-shell")?.removeAttribute("aria-busy");
        // Back on the module's screen if its page is still shown, so later updates don't retry and toast again.
        const mod = typeof AppModules === "function" ? AppModules.forPath?.(window.location.pathname) : null;
        if (mod) m.screen = mod.screen;
        if (!this.startFailed(error)) this.view.toast(StorageError.describe?.(error)?.message || "JARC couldn't load your workspaces. Try again in a moment.");
        return false;
      }
      const dirty = m.shellDirty, keep = m.shellKeep;
      m.shellOnly = false;
      if (dirty && keep) Object.assign(m, keep);
      m.screen = screen; this.shellOnly = false; m.shellDirty = false; m.shellKeep = null; this.jarcLoading = null;
      this.syncEntraProfile();
      if (dirty) m.save({ op: "updateUserState" });
      this.startBackground();
      if (this.imports?.trackerOn) this.imports.refreshTracker?.(true); // the workspaces are known now: their imports too
      return true;
    })();
    return this.jarcLoading;
  }
  // Actions that work while JARC's data isn't loaded yet; anything else loads it first (then runs as usual).
  static SHELL_ACTIONS = new Set(["toggle-nav","collapse-nav","close-overlay","notifications","notification-filter","mark-notifications","profile-menu","theme","shortcuts","request-logout","confirm-logout","lock-session","retry-save","dismiss-hint","entra-sign-in","entra-sign-out"]);
  // An action for the People directory (EmployeesPanel): emp-* from inside #employees-root, and fabric-* from inside it or from
  // a saved-filter dialog (#overlay-root) opened while its screen is shown. Never from #fabric-root.
  peopleAction(action, target) {
    if (typeof action !== "string" || (!action.startsWith("emp-") && !action.startsWith("fabric-"))) return false;
    if (target?.closest?.("#employees-root")) return true;
    return this.model.screen === "employees" && action.startsWith("fabric-s-") && Boolean(target?.closest?.("#overlay-root .fx-sf-dialog"));
  }
  shellAction(action, target) {
    if (action.startsWith("fabric-") || AppController.SHELL_ACTIONS.has(action)) return true;
    if (this.employees && this.peopleAction(action, target)) return true; // the People directory needs no JARC data either
    return action === "nav" && Boolean(AppModules.forScreen(target.dataset.screen));
  }

  // ---- App modules: entering and leaving. On entry from JARC, where the person was (screen, workspace, board, saved view) is
  // remembered in memory and in this tab's sessionStorage (IDs only; it survives a refresh, never another tab or person). "Back
  // to …" returns there; a board deleted meanwhile, or no snapshot (a direct link), falls back to the current board, then Home.
  static MODULE_RETURN_KEY = "jarc-module-return";
  get inModule() { return typeof AppModules === "function" && Boolean(AppModules.active(this)); }
  enterModule(id) {
    const mod = AppModules.byId(id);
    if (!mod || !AppModules.isVisible(mod, this)) return false;
    if (!AppModules.forScreen(this.model.screen)) this.rememberReturn();
    if (this.model.screen !== mod.screen || this.model.boardLinkProblem) this.model.openScreen(mod.screen);
    return true;
  }
  rememberReturn() {
    const m = this.model;
    if (this.shellOnly) return;
    const snap = { screen: m.boardLinkProblem ? "home" : m.screen, workspaceId: m.currentWorkspaceId ?? null, boardId: m.screen === "board" ? (m.currentBoardId ?? null) : null, savedViewId: m.screen === "board" ? (m.activeSavedViewId ?? null) : null };
    this.moduleReturn = snap; this.returnCleared = false;
    try { window.sessionStorage?.setItem(AppController.MODULE_RETURN_KEY, JSON.stringify({ screen: snap.screen, workspaceId: this.model.serverId?.(snap.workspaceId) ?? snap.workspaceId, boardId: snap.boardId === null ? null : (this.model.serverId?.(snap.boardId) ?? snap.boardId), savedViewId: snap.savedViewId === null ? null : (this.model.serverId?.(snap.savedViewId) ?? snap.savedViewId) })); } catch { /* storage blocked: memory only */ }
  }
  storedReturn() {
    try {
      const v = JSON.parse(window.sessionStorage?.getItem(AppController.MODULE_RETURN_KEY) || "null");
      return v && typeof v === "object" && typeof v.screen === "string" ? v : null;
    } catch { return null; }
  }
  clearModuleReturn() { this.moduleReturn = null; this.returnCleared = true; try { window.sessionStorage?.removeItem(AppController.MODULE_RETURN_KEY); } catch { /* blocked */ } }
  // Where "Back to …" goes: { screen: "board", workspace, board, savedViewId } or { screen }. Board IDs compare as server IDs.
  moduleReturnTarget() {
    const m = this.model, snap = this.moduleReturn || this.storedReturn();
    const find = (id) => { if (id === null || id === undefined || id === "") return null; const key = String(m.serverId?.(id) ?? id); for (const w of m.workspaces || []) for (const b of w.boards || []) if (!b.archived && (String(b.id) === String(id) || String(m.serverId?.(b.id) ?? b.id) === key)) return { workspace: w, board: b }; return null; };
    if (snap && snap.screen !== "board") return { screen: AppController.HISTORY_SCREENS.has(snap.screen) || snap.screen === "system-health" ? snap.screen : "home" };
    const hit = find(snap?.boardId) || (snap ? null : find(m.currentBoardId));
    if (hit) return { screen: "board", ...hit, savedViewId: snap?.savedViewId ?? null };
    return { screen: "home" };
  }
  moduleReturnLabel() {
    if (this.shellOnly) return "Back to JARC";
    const t = this.moduleReturnTarget();
    return t.screen === "board" ? `Back to ${t.board.name}` : "Back to JARC";
  }
  exitModule() {
    if (this.shellOnly) { this.loadJarc({ prefetch: false }).then((ok) => { if (ok) { this.exitModule(); this.update(); } }); return; }
    const m = this.model, t = this.moduleReturnTarget();
    this.clearModuleReturn();
    if (t.screen !== "board") { m.openScreen(t.screen); return; }
    // The board's view stays as it was (still in memory): no openBoard, which would reset it to Main Table.
    m.currentWorkspaceId = t.workspace.id; m.currentBoardId = t.board.id; m.openScreen("board");
    m.ensureBoardRecords?.(t.board.id);
    if (t.savedViewId !== null && t.savedViewId !== undefined && String(m.serverId?.(m.activeSavedViewId) ?? m.activeSavedViewId) !== String(t.savedViewId)) {
      const v = (t.board.savedViews || []).find((x) => String(x.id) === String(t.savedViewId) || String(m.serverId?.(x.id) ?? x.id) === String(t.savedViewId));
      if (v) m.applyView(v.id);
    }
  }
  // ---- Live updates (resource mode): other people's saved changes appear without a reload --------------------------
  startLive() {
    const adapter = this.model.storage.adapter;
    if (this.live || !adapter.fetchRemote || typeof LiveUpdates === "undefined") return;
    this.remoteQueue ??= []; this.liveState = "connecting"; // a board's saved copy may already have asked to be checked (revalidateBoard)
    this.live = new LiveUpdates({
      baseUrl: adapter.http.baseUrl, since: this.loadStartedAt, request: (method, p) => adapter.http.request(method, p, undefined, { background: true }),
      onChanges: (events) => {
        // File changes never alter records: they refresh only the files of the records concerned.
        const comments = events.filter((e) => /^comment\./.test(e.action));
        if (comments.length) this.comments?.onRemote(comments);
        const files = events.filter((e) => /^attachment\./.test(e.action)), rest = events.filter((e) => !/^(attachment|comment)\./.test(e.action));
        if (files.length) this.applyRemoteFiles(files);
        if (rest.length) { if (typeof FilterValuePicker === "function") FilterValuePicker.forgetChanges(rest); this.remoteQueue.push(...rest); this.processRemote(); }
        this.scheduleFeed();
      },
      onResync: () => this.resync(),
      onSessionEnded: () => { this.stopLive(); window.dispatchEvent(new CustomEvent("jarc-session-expired")); },
      // connectAt: when this connection attempt began. A refresh asked for because something failed while disconnected (needsResync)
      // needs data from no earlier than that moment, which the server's own resync fetch already provides (D5 coalescing).
      onState: (state) => {
        if (state === "connecting" || state === "reconnecting") this.connectAt = performance.now();
        // c541026: back = live again after a lost connection (computed BEFORE liveState changes); the first connection is not a return.
        const back = state === "live" && this.liveWasLost; this.liveWasLost = state !== "live" && (this.liveWasLost || this.liveState === "live");
        this.liveState = state; this.saveFeedback(); if (state === "live" && this.needsResync) { this.needsResync = false; this.resync(this.connectAt); }
        if (back) this.refreshRelatedAfterReconnect();
      }
    }).start();
    window.addEventListener("pagehide", () => this.stopLive(), { once: true });
  }
  // Live connection back after a gap (e.g. a server restart with another JARC_MIRROR_COLUMNS value, or access changed meanwhile):
  // the open board's Connect / Mirror answers are re-asked at once for the rows on screen (one batched /related, ≤ 200 rows per
  // request), so current authorization and Mirror scope apply. What is shown stays until the server's fresh answer replaces it.
  refreshRelatedAfterReconnect() { const m = this.model; if (!m.board || !m.relationsReadable) return; m.expireRelated(); this.patchRelationCells(m.board.id); }
  stopLive() { this.live?.stop(); this.live = null; this.liveState = null; clearTimeout(this.remoteTimer); }
  // Reload everything this tab shows (after a gap the server couldn't replay). gapAt (performance.now() time): the data must be
  // fresh from that moment on; processRemote skips a board (or the workspace list) whose full fetch already STARTED at or after it,
  // so two resync requests for the same gap fetch once (live-auth D5). A request no fetch has covered yet is always fetched.
  resync(gapAt = performance.now()) {
    if (typeof FilterValuePicker === "function") FilterValuePicker.cache.clear(); // value suggestions are asked again after a gap
    this.model.attachmentBoards.clear(); this.ensureAttachments();
    const events = [{ action: "workspace.updated", workspaceId: null, gapAt }];
    for (const w of this.model.workspaces) for (const b of w.boards) if (this.model.boardLoadState(b.id).state !== "none") events.push({ action: "board.updated", boardId: b.id, workspaceId: w.id, gapAt });
    this.remoteQueue.push(...events); this.processRemote(); this.scheduleFeed();
  }
  scheduleFeed() { clearTimeout(this.feedTimerSoon); this.feedTimerSoon = setTimeout(() => this.loadFeed(), Math.max(0, 1500 - (Date.now() - (this.feedAt || 0)))); }
  // What a reload would lose (the update notice's Reload asks first; BuildCheck.js): saves still running or failed, edits in
  // the open record form, unsaved changes to the open saved view (filters, sort, columns), text being typed. Labels only
  // (strings; saves as { text, kind }).
  unsavedWork() {
    const m = this.model, out = [];
    // A save running or failed is never discarded by Reload: it waits for the first and refuses with the second (BuildCheck.js).
    if (m.pendingSaves > 0 || this.busy) out.push({ text: "Changes are still being saved", kind: "saving" });
    if (m.failure || m.saveState === "error") out.push({ text: "A change couldn't be saved yet", kind: "failed" });
    const form = document.querySelector('form.record-drawer[data-action="record-form"]');
    if (this.hasUnsavedRecordEdits()) out.push("The open record has unsaved edits");
    try { if (m.viewChanged) out.push(`The view “${m.activeView?.name || "this view"}” has unsaved changes`); } catch { /* can't tell */ }
    const typing = document.activeElement;
    if (!form?.contains(typing) && typing?.matches?.("#app input:not([type=search]):not([type=checkbox]):not([type=radio]), #app textarea") && typing.value !== typing.defaultValue) out.push("Text you're typing hasn't been saved");
    return out;
  }
  // PE-3: a change that couldn't be saved (waiting for Retry) is kept only in this page (BoardModel.failure, never stored).
  // Microsoft sign-in and sign-out reload or leave the page, so Lock and Sign out ask first. The temporary (dev) sign-in
  // doesn't reload: the change stays there, so nothing is asked. Nothing is stored and no session is extended.
  // An unconfirmed save (PE-1: sent, no answer) may already be on the server, so it is never called "not saved".
  static FAILED_EDIT_NOTE = "A change couldn't be saved yet, and it is kept only in this page.";
  static UNCONFIRMED_EDIT_NOTE = "JARC couldn't confirm whether a change was saved, and it is kept only in this page.";
  // What a manual Lock or Sign out would lose, or leave running (only these two actions ask; the idle lock and an ended session
  // never do: they go straight to the sign-in screen).
  //   failed:   a change that couldn't be saved waits for Retry (Microsoft sign-in only: signing in again reloads the page).
  //   kept:     what was typed into new records JARC couldn't confirm (MINOR-1). Cleared by Lock and Sign out in every sign-in mode.
  //   checking: a Retry is checking the connection; nothing is sent yet, and after Lock or Sign out it isn't sent (retrySave).
  //   sending:  a Retry's save is already on its way; Lock and Sign out don't cancel it, so the server may still accept it.
  //   saving:   FU-LOCK-IN-FLIGHT: a change's FIRST save is on its way, or a dialog's save is running (Microsoft sign-in only, as
  //             failed: its answer would reach a page that signing in reloads). Not cancelled by Lock or Sign out either.
  pendingWork() {
    const failed = Boolean(this.entra && AppView.failedEditPending(this.model)), kept = (this.unsavedCreates || []).length;
    const checking = Boolean(this.retrying), sending = Boolean(this.retrySending);
    const saving = Boolean(this.entra && !sending && (this.model.pendingData > 0 || this.busy));
    // O-1 / O-3: edits — typed cell values JARC kept after they stopped being pending (keptEdits; cleared like kept).
    const edits = (this.keptEdits || []).length;
    return { failed, unconfirmed: failed && this.waitsUnconfirmed(), kept, edits, checking, sending, saving, any: failed || kept > 0 || edits > 0 || saving || Boolean(this.entra && (checking || sending)) };
  }
  // FU-LOCK-IN-FLIGHT: a manual Lock (Microsoft sign-in) while a save is on its way. The save isn't cancelled, and its answer comes
  // back to this page behind the sign-in screen, which then says what happened (lockSavingState; AppView.renderEntraGate) until
  // signing in reloads the page. In memory only: nothing is stored, nothing is sent again, and no value is shown on that screen.
  //   rollbacks: the model's count of refused / failed saves at the lock; ok: whether the last save then running was accepted;
  //   sure: only a plain save with nothing already waiting can be called "saved" (a dialog's save reports in its dialog, which is gone).
  noteLockSaving() {
    const m = this.model; this.lockSaving = null;
    if (!this.entra || !(m.pendingData > 0 || this.busy)) return;
    const note = this.lockSaving = { rollbacks: m.rollbacks || 0, sure: !this.busy && !AppView.failedEditPending(m), ok: null };
    Promise.resolve(m.lastSave).then((ok) => { note.ok = ok === true; }, () => { note.ok = false; }).then(() => setTimeout(() => this.redrawLockNote(), 0));
  }
  // "" (nothing to say: not a manual Lock with a save running, or a mandatory gate, which shows only its own text) | "sending" |
  // "refused" (the server refused a change and nothing of it waits for Retry: not saved) |
  // "saved" (every save then running was accepted) | "unknown" (it ended without a failure this page still holds, yet JARC can't
  // vouch that it was saved). A refused or unconfirmed save is the failure itself (AppView.failedEditPending), as before.
  lockSavingState() {
    const note = this.lockSaving, m = this.model;
    if (!note || !this.entra || (this.entraGate && this.entraGate !== "signed-out") || this.auth.authenticated) return "";
    if (m.pendingData > 0 || this.busy || note.ok === null) return "sending";
    if (note.refused) return "refused"; // a refusal told nowhere else (onRollback: a column change or a move the server refused)
    return note.sure && note.ok && (m.rollbacks || 0) === note.rollbacks && !AppView.failedEditPending(m) ? "saved" : "unknown";
  }
  // The answer arrived behind the Lock screen: that screen is drawn again with the outcome (never while a sign-in is starting),
  // only when what it says changes, and the sign-in button keeps the keyboard focus if it had it.
  redrawLockNote() {
    const note = this.lockSaving, m = this.model;
    if (!note || !this.entra || (this.entraGate && this.entraGate !== "signed-out") || this.auth.authenticated || this.root.querySelector(".entra-button[disabled]")) return;
    const says = `${this.lockSavingState()}|${AppView.failedEditPending(m) ? (m.storage?.unconfirmed ? "unconfirmed" : "failed") : ""}`;
    if (says === note.says) return;
    note.says = says;
    const focused = Boolean(document.activeElement?.classList?.contains("entra-button"));
    this.update();
    if (focused) this.root.querySelector(".entra-button")?.focus();
  }
  // verb: "lock" or "sign out". { title, text, extras } for the warning, or null when nothing would be lost. It says plainly what
  // going ahead discards, never calls an unconfirmed change "not saved", and never says Lock or Sign out cancels a save already sent.
  pendingWarning(verb) {
    const w = this.pendingWork(); if (!w.any) return null;
    const reload = verb === "lock" ? "signing in again reloads the page and " : "", parts = [], extras = [];
    if (w.failed) parts.push(w.unconfirmed
      ? `${AppController.UNCONFIRMED_EDIT_NOTE} If you ${verb} anyway, ${reload}the change is discarded from this page and can't be recovered: it may or may not have reached the server, so check the board before making it again.`
      : `${AppController.FAILED_EDIT_NOTE} If you ${verb} anyway, ${reload}the change is discarded: it is not saved and can't be recovered.`);
    // O-1 (D5): which change, when it is a record cell's (after the sentences above, which stay word for word).
    const pend = w.failed ? this.model.pendingSummary?.() : null;
    if (pend) parts.push(`The change: ${AppView.clip(pend.label, 40)} on ${AppView.clip(pend.record, 40)}${pend.count > 1 ? ` and ${pend.count - 1} more` : ""}, “${AppView.clip(pend.value, 80) || "empty"}”.`);
    if (w.checking) parts.push(`JARC is checking the connection before retrying it. If you ${verb} now, it isn't sent.`);
    else if (w.sending) parts.push(`A retry of a change is on its way to the server. ${verb === "lock" ? "Locking" : "Signing out"} doesn't cancel it: if the server accepts it, it is saved. ${this.entra
      ? "If it fails, it is discarded; if no answer comes back, it may or may not have been saved, so check the board after signing in again."
      : "If it fails, it waits for Retry in this page."}`);
    else if (w.failed) { parts.push(w.unconfirmed ? "Retry now to check and save it first." : "Retry now to save it first."); extras.push({ action: "retry-save", label: "Retry now" }); }
    // FU-LOCK-IN-FLIGHT: a first save on its way. Never "cancelled", never "lost": refused = not saved; no answer = unknown.
    if (w.saving) parts.push(verb === "lock"
      ? "A change is still being sent to the server. Locking doesn't cancel it: if the server accepts it, it is saved. If the server refuses it, it is not saved and can't be retried after you lock; if no answer comes back, it may or may not have been saved. The sign-in screen then says which. To be sure, choose Cancel and wait until the save status says Saved."
      : "A change is still being sent to the server. Signing out doesn't cancel it, and this page closes before the answer arrives: it may or may not be saved, and JARC can't tell you which. To be sure, choose Cancel and wait until the save status says Saved; otherwise check the board after signing in again.");
    if (w.kept) {
      const one = w.kept === 1;
      parts.push(`JARC also keeps what you typed into ${one ? "a new record" : `${w.kept} new records`} it couldn't confirm. ${one ? "It" : "They"} may already have been created on the server. These values are kept only in this tab and are cleared if you ${verb} anyway: review them first to copy the values or check the board.`);
      extras.push({ action: "retry-save", state: "kept", label: "Review values" });
    }
    if (w.edits) {
      // M2 (PE-1): a value from a save JARC couldn't confirm may be on the server: never "wasn't saved".
      const one = w.edits === 1, unsure = this.keptUnconfirmed();
      const what = unsure === "all" ? `that JARC couldn't confirm ${one ? "was" : "were"} saved (check the board)` : unsure ? "that weren't saved or that JARC couldn't confirm were saved (check the board)" : `that ${one ? "wasn't" : "weren't"} saved`;
      const ops = this.keptOperations();
      parts.push(`JARC also ${ops ? "lists" : "keeps"} ${ops ? (one ? "a change" : `${w.edits} changes`) : one ? "a value" : `${w.edits} values`} you ${ops ? "made" : "typed"} ${what}. ${one ? "It is" : "They are"} kept only in this tab and ${one ? "is" : "are"} cleared if you ${verb} anyway: review ${one ? "it" : "them"} first to ${ops ? `see how to do ${one ? "it" : "them"} again` : `copy ${one ? "it" : "them"}`}.`);
      if (!w.kept) extras.push({ action: "retry-save", state: "kept", label: ops ? "Review changes" : "Review values" });
    }
    const title = verb !== "lock" ? "Sign out of Jarc?"
      : w.sending || w.saving ? "Lock while a change is being saved?"
      : w.failed ? (w.unconfirmed ? "Lock with a change not confirmed?" : "Lock with a change not saved?")
      : w.checking ? "Lock while a change is being retried?"
      : w.kept || this.keptUnconfirmed() ? `Lock and clear ${!w.kept && this.keptOperations() ? "changes" : "values"} JARC couldn't confirm?`
      : `Lock and clear ${this.keptOperations() ? "changes" : "values"} that weren't saved?`;
    return { title, text: parts.join(" "), extras };
  }
  // The open record form (the side editor) holds edits not saved yet. Asked by unsavedWork and by the Command Center, which
  // would replace the form (CommandCenter.open).
  hasUnsavedRecordEdits() {
    const form = document.querySelector('form.record-drawer[data-action="record-form"]');
    if (!form?.dataset.initial) return false;
    try { return JSON.stringify(this.view.formValues(form)) !== JSON.stringify(JSON.parse(form.dataset.initial)); } catch { return false; } // can't tell
  }
  // Applies queued changes when nothing of this tab's own is being saved: fetch first (network only), then — if a save
  // started meanwhile — fetch again later; otherwise update the cached server copy and the model in one step.
  async processRemote() {
    if (this.remoteBusy || !this.remoteQueue?.length) return;
    if (!this.signedIn) return; // FU-AUTH-POLL: the session ended: nothing is fetched (the queue waits for a sign-in)
    const saving =() => this.model.pendingSaves > 0 || this.busy;
    if (saving()) { clearTimeout(this.remoteTimer); this.remoteTimer = setTimeout(() => this.processRemote(), 300); return; }
    this.remoteBusy = true;
    // dataSaves: saves that change shared data (BoardModel.save) — a per-user save (selection, last view) never makes an answer stale.
    // D5: resync refreshes already covered by a full fetch that started at or after their gap moment are dropped (never fetched twice).
    const fullAt = (this.fullFetchAt ||= new Map()), keyOf = (e) => (e.action === "workspace.updated" ? "*workspaces" : e.action === "board.updated" && e.boardId ? String(e.boardId) : null);
    const events = this.remoteQueue.splice(0).filter((e) => e.gapAt === undefined || !keyOf(e) || !((fullAt.get(keyOf(e)) ?? -Infinity) >= e.gapAt)), adapter = this.model.storage.adapter, seq = this.model.dataSaves;
    if (!events.length) { this.remoteBusy = false; return; }
    const startedAt = performance.now(); // recorded as covering only once this fetch has been applied (a failed or discarded one covers nothing)
    try {
      const plan = await adapter.fetchRemote(events);
      // A save started (and maybe even finished) while fetching: what was fetched may predate it. Fetch again.
      if (saving() || this.model.dataSaves !== seq) { this.remoteQueue.unshift(...events); return; }
      const { reconcile, summary } = adapter.commitRemote(plan);
      for (const e of events) { const k = keyOf(e); if (k && !((fullAt.get(k) ?? -Infinity) > startedAt)) fullAt.set(k, startedAt); }
      const before = this.remoteSnapshot(summary);
      if (this.model.applyRemote(reconcile)) this.renderRemote(summary, before, events);
      const boardId = this.model.board?.id, reloaded = boardId && [...summary.boards].some((id) => String(id) === String(this.model.serverId?.(boardId) ?? boardId));
      if (reloaded) this.model.afterBoardReload(boardId); else this.model.scheduleViewCount();
      this.afterRevalidate(summary);
    } catch { this.remoteQueue.unshift(...events); this.needsResync = true; this.revalidateFailed(events); } // e.g. offline: retried when live again
    finally {
      this.remoteBusy = false;
      // FU-AUTH-POLL: never re-armed once the session ended (a 401 here would otherwise repeat every 300 ms behind the gate).
      if (this.remoteQueue.length && this.signedIn) { clearTimeout(this.remoteTimer); this.remoteTimer = setTimeout(() => this.processRemote(), 300); }
    }
  }
  // ---- A board's saved copy (BoardCache) and keeping the open board current ------------------------------------------
  // The server's copy of a board is asked for through the same path as live updates (processRemote): an answer that may
  // predate a save made here is fetched again, nothing is applied while a save runs, and a cell being edited or a dialog
  // is never redrawn away (refreshBoardWhenIdle). copy: the board is showing its saved copy (timed, Retry on failure).
  revalidateBoard(boardId, { copy = false } = {}) {
    if (!boardId || !this.model.storage?.adapter?.fetchRemote) return;
    const id = String(this.model.serverId(boardId));
    if (copy) { (this.checking ||= new Map()).set(id, performance.now()); this.model.refreshFailed?.delete(id); }
    (this.remoteQueue ||= []).push({ action: "board.updated", boardId: id, workspaceId: null });
    this.processRemote();
  }
  afterRevalidate(summary) {
    for (const id of summary.refreshed || []) {
      const key = String(id), started = this.checking?.get(key);
      this.checking?.delete(key); this.staleTries?.delete(key); this.model.refreshFailed?.delete(key);
      if (started !== undefined) AppController.perf("board-refresh", { ms: Math.round(performance.now() - started) });
    }
    // The answer predated a save made here: asked for again (a few times), then offered as Retry.
    for (const id of summary.stale || []) {
      const key = String(id), tries = (this.staleTries ||= new Map()).get(key) || 0;
      if (tries < 3) { this.staleTries.set(key, tries + 1); setTimeout(() => this.revalidateBoard(key, { copy: true }), 1000); } else this.model.refreshFailed?.add(key);
    }
    if (summary.refreshed?.size || summary.stale?.size) this.refreshWhenIdle();
  }
  // The check failed (offline, server error): a board still showing its saved copy says so, with Retry. It's also retried
  // with every other queued change, as before.
  revalidateFailed(events) {
    // Redrawn only when a board first shows the failure: the queue retries every 300 ms while offline, and redrawing the page
    // on every retry would keep the page busy for nothing.
    let shown = false;
    for (const e of events) {
      const key = e.boardId && String(this.model.serverId(e.boardId));
      if (key && this.model.boardLoadState(e.boardId)?.state === "cached" && !this.model.refreshFailed?.has(key)) { this.model.refreshFailed?.add(key); shown = true; }
    }
    if (shown) this.refreshWhenIdle();
  }
  // The open board is read again only when live updates can't keep it current (not connected): every BOARD_REFRESH_MS while
  // the tab is visible, and on returning to the tab after at least that long. Connected, live updates already bring every
  // change, so no extra requests are made. Large boards (partly loaded) are kept current by their server view instead.
  static BOARD_REFRESH_MS = 60000;
  startBoardRefresh() {
    if (this.boardRefreshTimer || !this.model.storage?.adapter?.fetchRemote) return;
    if (!this.boardRefreshListening) document.addEventListener("visibilitychange", () => { // once, even when restarted after a sign-in
      if (document.visibilityState === "hidden") { this.hiddenAt = Date.now(); return; }
      const away = this.hiddenAt ? Date.now() - this.hiddenAt : 0; this.hiddenAt = 0;
      if (away >= AppController.BOARD_REFRESH_MS && this.liveState !== "live") this.refreshOpenBoard();
    });
    this.boardRefreshListening = true;
    this.boardRefreshTimer = setInterval(() => { if (document.visibilityState === "visible" && this.liveState !== "live") this.refreshOpenBoard(); }, AppController.BOARD_REFRESH_MS);
  }
  refreshOpenBoard() {
    if (!this.ready || !this.signedIn || this.model.screen !== "board" || !this.model.board || this.remoteBusy) return;
    if (["full", "cached"].includes(this.model.boardLoadState().state)) this.revalidateBoard(this.model.board.id);
  }
  // ---- Measurements: window.jarcPerf.entries (newest last, at most 100) and performance.measure("jarc:…"). Timings, a
  // source and a record count only — never names, values or IDs.
  static perf(name, detail = {}) {
    const log = (window.jarcPerf ||= { entries: [] });
    log.entries.push({ name, at: new Date().toISOString(), ...detail });
    if (log.entries.length > 100) log.entries.shift();
    try { if (detail.ms !== undefined) performance.measure(`jarc:${name}`, { start: Math.max(0, performance.now() - detail.ms), duration: detail.ms }); } catch { /* older browsers */ }
  }
  // A board just opened has its records drawn: how long it took, and where they came from (already here, this browser's saved
  // copy, or the server).
  notePerf() {
    const t = this.model.openTiming, board = this.model.board;
    if (!t || this.model.screen !== "board" || !board || String(board.id) !== String(t.boardId)) return;
    const state = this.model.boardLoadState().state;
    if (state === "loading" || state === "none") return;
    this.model.openTiming = null;
    if (state === "error") return;
    AppController.perf("board-open", { ms: Math.round(performance.now() - t.at), source: t.from === "memory" ? "memory" : t.from === "copy" || state === "cached" ? "saved copy" : "server", records: (board.records || []).length });
  }
  remoteSnapshot(summary) { const ids = new Set(summary.records.map((r) => String(r.id))); return new Map(this.model.rows.filter((r) => ids.has(String(r.id))).map((r) => [String(r.id), JSON.parse(JSON.stringify(r))])); }
  actorFor(events, recordId) { const e = [...events].reverse().find((x) => !recordId || x.recordId === recordId); const p = e?.actorId ? this.model.people.get(`user:${e.actorId}`) : null; return p ? p.displayName : "A colleague"; }
  // Smallest possible update: changed cells are patched in place (with a brief highlight); added, removed or reordered
  // records re-render just the board area; structure changes re-render the app once nothing is open or being typed.
  renderRemote(summary, before, events) {
    const board = this.model.board, onBoard = this.model.screen === "board" && board;
    if (this.model.undoClearedByRemote) { this.model.undoClearedByRemote = false; }
    if (onBoard && summary.removedBoards.has(String(board.id))) { this.view.toast("This board was deleted by a colleague."); this.model.openScreen("home"); this.update(); return; }
    this.reconcileOpenForm(summary, before, events);
    if (summary.structure || [...summary.boards].some((id) => String(id) !== String(board?.id)) || !onBoard) { this.refreshWhenIdle(); if (!onBoard || summary.structure) return; }
    // The open board's own settings changed (name, views, columns…): redraw the whole screen once nothing is being
    // edited. Record changes keep the in-place cell updates below.
    if (summary.boardConfig?.has(board.id) || summary.boardConfig?.has(String(board.id))) { this.refreshWhenIdle(); return; }
    const here = (r) => String(r.boardId) === String(board.id);
    const filtered = Boolean(this.model.filtersActive || this.model.query || this.model.status !== "All" || this.model.columnFilter || this.model.sortKey || this.model.grouped || this.model.quickFilter !== "all" || this.model.showArchived || this.model.currentView !== "table");
    let region = summary.boards.has(board.id) || summary.boards.has(String(board.id)) || summary.removed.some(here) || summary.records.some((r) => here(r) && (r.isNew || r.order));
    for (const r of summary.records.filter(here)) {
      if (r.isNew || r.order) continue;
      for (const field of r.fields) {
        const input = this.root.querySelector(`.cell-input[data-id="${CSS.escape(String(r.id))}"][data-field="${CSS.escape(field)}"]`);
        if (input) { this.markEditorRemote(input, r.id, field, this.actorFor(events, r.id)); continue; }
        if (filtered) { region = true; continue; }
        this.patchCell(r.id, field, false);
        this.flashCell(r.id, field);
      }
    }
    if (region) this.refreshBoardWhenIdle();
  }
  // Re-renders the board area unless the person is typing in it or a dialog is open (then once they finish).
  refreshBoardWhenIdle() {
    const active = document.activeElement, overlay = this.root.querySelector("#overlay-root");
    if (overlay?.children.length || this.tapping || (active && this.root.contains(active) && active.matches('input:not([type="checkbox"]),textarea,select'))) { this.pendingRefresh = true; return; }
    this.refreshBoard();
  }
  // A colleague changed the cell being edited: keep what's typed, show their value; Save then asks which to keep.
  markEditorRemote(input, id, field, actor) {
    const row = this.model.rows.find((r) => String(r.id) === String(id)), column = this.model.board.columns.find((c) => c.key === field);
    if (!row || !column) return;
    input.dataset.remoteValue = String(row[field] ?? ""); input.dataset.remoteBy = actor;
    const td = input.closest("td"); td.classList.add("has-remote-change");
    let note = td.querySelector(".remote-note"); if (!note) { note = document.createElement("span"); note.className = "remote-note"; note.setAttribute("role", "status"); td.append(note); }
    note.textContent = `${actor} changed this to “${this.model.valueText(column, row[field]) || "empty"}”`;
  }
  // The open record form follows colleagues' changes to fields not yet touched here; touched fields are flagged.
  reconcileOpenForm(summary, before, events) {
    const form = this.root.querySelector('form.record-drawer[data-action="record-form"]'); if (!form) return;
    const id = form.querySelector('[name="id"]')?.value; if (!id) return;
    if (summary.removed.some((r) => String(r.id) === String(id))) { this.view.formNotice(form, `<strong>${this.view.escape(this.actorFor(events, id))} deleted this record.</strong> Your changes can't be saved.`, "error"); form.querySelector('button.primary[type="submit"], .modal-actions .primary')?.setAttribute("disabled", ""); return; }
    const change = summary.records.find((r) => String(r.id) === String(id)); if (!change) return;
    const row = this.model.rows.find((r) => String(r.id) === String(id)); if (!row) return;
    const initial = JSON.parse(form.dataset.initial || "{}"), now = this.view.formValues(form), conflicts = [];
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    for (const key of change.fields) {
      if (!(key in initial)) continue;
      const theirs = this.model.isMultiColumn(this.model.board.columns.find((c) => c.key === key)) ? this.model.valueList(row[key]) : typeof row[key] === "boolean" ? row[key] : String(row[key] ?? "");
      if (same(now[key], initial[key])) { this.view.setFormValue(form, key, theirs); initial[key] = theirs; }
      else conflicts.push(key);
    }
    form.dataset.initial = JSON.stringify(initial);
    const actor = this.view.escape(this.actorFor(events, id));
    if (conflicts.length) { form.dataset.conflicts = JSON.stringify(conflicts); this.view.formNotice(form, `<strong>${actor} also changed ${conflicts.map((k) => this.view.escape(this.model.board.columns.find((c) => c.key === k)?.label || k)).join(", ")}.</strong> Saving will replace their value with yours.`, "warning"); }
    else this.view.formNotice(form, `<strong>${actor} updated this record.</strong> Fields you haven't changed now show their latest values.`);
  }

  // ---- People columns: the colleagues who can be assigned in the open workspace (server directory, resource mode).
  async loadPeople(force = false) {
    const adapter = this.model.storage.adapter, workspace = this.model.workspace;
    if (!adapter.loadPeople || !workspace) return;
    if (!force && this.peopleKey === workspace.id && Date.now() - (this.peopleAt || 0) < 60000) return;
    this.peopleKey = workspace.id; this.peopleAt = Date.now();
    try { this.model.setPeople(await adapter.loadPeople(workspace.id)); this.refreshWhenIdle(); }
    catch { this.peopleAt = 0; /* names stay as they are; the picker offers Retry by reopening */ }
  }
  // ---- Notifications: the shared activity feed (who changed what, where, when), resource mode.
  async loadFeed() {
    const adapter = this.model.storage.adapter;
    if (!adapter.loadActivityFeed || this.feedLoading) return;
    this.feedLoading = true;
    try {
      this.model.feed = await adapter.loadActivityFeed();
      if (this.root.querySelector(".notification-drawer")) { this.view.showNotifications(this.model, this.feedFilter || "all"); this.markPanel("notifications"); }
      const badge = this.root.querySelector(".notification-button"); if (badge) { const n = this.model.unreadCount; badge.querySelector("b")?.remove(); if (n) badge.insertAdjacentHTML("beforeend", `<b>${n}</b>`); }
    } catch { /* keep the last feed; the drawer still opens */ }
    finally { this.feedLoading = false; }
  }
  update() {
    this.pendingRefresh = false;
    this.syncBackground();
    this.imports?.ensureTracker();
    this.conversionPanel?.boardShown();
    this.model.syncReveal?.(); // a record revealed from search: ended once its view or filters changed (BoardModel.syncReveal)
    this.model.syncServerQuery?.();
    this.view.commentsEnabled = Boolean(this.comments?.available);
    if (this.view.commentsEnabled && this.model.screen === "board" && this.model.board && this.countsBoardId !== this.model.board.id) { this.countsBoardId = this.model.board.id; this.model.commentCounts = {}; this.comments.loadCounts(this.model.board.id); }
    // The open view was deleted (here or by a colleague): back to Main Table.
    if (this.model.screen === "board" && this.model.board && this.model.activeSavedViewId !== null && this.model.activeSavedViewId !== undefined && !this.model.activeView) this.model.openMainTable();
    if (this.entra && (this.entraGate || !this.auth.authenticated)) { this.navOpen = false; this.applyNav(); this.view.renderEntraGate(this.entraGate || "signed-out", this.model, { saving: this.lockSavingState() }); return; }
    if (!this.auth.authenticated) this.navOpen = false; // sign-in screens have no drawer
    // Started at a module's own link: a JARC screen (from any path: a shortcut, Back, a button) waits for JARC's data first.
    if (this.shellOnly && this.jarcLoading) return; // whatever asked for JARC's data draws once it's there
    if (this.shellOnly && this.ready && typeof AppModules === "function" && !AppModules.active(this)) { this.loadJarc().then((ok) => { if (ok) this.update(); }); return; }
    // Left the module some other way (a board from search, a sidebar screen): the way back is no longer needed.
    if ((this.moduleReturn || !this.returnCleared) && this.ready && !this.shellOnly && typeof AppModules === "function" && !AppModules.forScreen(this.model.screen)) this.clearModuleReturn();
    const focus = this.focusedControl(), scroll = this.scrollState();
    this.auth.authenticated ? this.view.render(this.model) : this.view.renderLogin(this.auth,this.model); this.applyNav(); this.saveFeedback();
    // A different screen or board starts at the top; re-renders of the same one keep their scroll position.
    const place = `${this.model.screen}:${this.model.screen === "board" ? this.model.board?.id : ""}`;
    this.scheduleVirtual(); this.refocus(focus); if (place === this.lastPlace) this.restoreScroll(scroll); else if (this.lastPlace !== undefined) window.scrollTo(0, 0);
    this.lastPlace = place;
    if (this.ready && this.model.workspace && this.model.workspace.id !== this.peopleKey) this.loadPeople();
    this.ensureAttachments(); this.trackRows(); this.reapplyFlashes(); this.reapplySearchTarget(); this.syncBoardUrl(); this.notePerf();
  }
  // ---- Direct board links (resource mode): the address bar shows /boards/{boardId} while a board is open, such a link opens
  // that board after sign-in, and Back/Forward move between the boards opened. Access is unchanged: a link only finds boards
  // the server already listed for this person. Local mode keeps its single address.
  static BOARD_PATH = /^\/boards\/([^/]{1,200})\/?$/;
  static HISTORY_SCREENS = new Set(["home", "mywork", "integrations"]); // screens that Back/Forward may return to
  get boardLinksEnabled() { return this.model.storage?.adapter?.mode === "resource" && /^https?:$/.test(window.location.protocol) && typeof window.history?.pushState === "function"; }
  // What a path asks for: undefined (not a board link), null (not a valid board link) or its token: the public board number
  // ("100001": plain decimal, no leading zeros) or, for links made before numbers existed, the server ID (lowercase).
  static boardIdInPath(pathname) {
    const match = AppController.BOARD_PATH.exec(pathname || "");
    if (!match) return undefined;
    let id; try { id = decodeURIComponent(match[1]); } catch { return null; }
    if (/^[1-9][0-9]{0,11}$/.test(id)) return id;
    return BoardModel.isRecordId(id) ? id.toLowerCase() : null;
  }
  // The board's shareable address on this site: its public number, or its server ID for a board that has no number yet (from
  // before numbers existed, until the backfill); null while it is still being created.
  boardLinkFor(board) {
    if (!board) return null;
    if (board.publicId !== undefined && board.publicId !== null && /^[1-9][0-9]{0,11}$/.test(String(board.publicId))) return `${window.location.origin}/boards/${board.publicId}`;
    const id = this.model.serverId(board.id); return BoardModel.isRecordId(id) ? `${window.location.origin}/boards/${id.toLowerCase()}` : null;
  }
  // Shows what the address asks for (at startup and on Back/Forward). Returns whether anything changed; already showing it → nothing.
  applyBoardUrl({ screen = null } = {}) {
    if (!this.boardLinksEnabled) return false;
    const id = AppController.boardIdInPath(window.location.pathname), model = this.model;
    if (id === undefined) {
      // People directory (/admin/employees/…): an app module (AppModules "employees") for the people who may open it; arriving
      // from a JARC screen (Back/Forward) remembers the way back, as for Fabric. For someone who may not open it (or a list they
      // may not open) the screen shows its no-access state in the normal layout; nothing is requested and no data is drawn.
      const people = this.employees && typeof EmployeesPanel === "function" ? EmployeesPanel.parsePath(window.location.pathname, window.location.search) : undefined;
      if (people !== undefined) {
        const visible = Boolean(this.employees.visible), changed = visible ? Boolean(this.employees.applyRoute(people)) : false;
        if (model.screen !== "employees" || model.boardLinkProblem) { if (visible && this.ready && !this.shellOnly && typeof AppModules === "function" && !AppModules.forScreen(model.screen)) this.rememberReturn?.(); model.openScreen("employees"); return true; }
        return changed;
      }
      // App module paths (/fabric/… for Fabric Data): only for the people who may open the module; anyone else gets the usual
      // screen (and the address becomes /). Arriving from a JARC screen (Back/Forward) remembers the way back.
      const modules = typeof AppModules === "function" ? AppModules.all() : (this.fabric && typeof FabricDataPanel === "function" ? [{ id: "fabric", screen: "fabric", visible: (c) => Boolean(c.fabric?.visible), parsePath: (p, s) => FabricDataPanel.parsePath(p, s), applyRoute: (c, r) => c.fabric.applyRoute(r) }] : []);
      for (const mod of modules) {
        let route; try { route = mod.parsePath(window.location.pathname, window.location.search); } catch { route = undefined; }
        if (route === undefined || !mod.visible(this)) continue;
        const changed = Boolean(mod.applyRoute(this, route));
        if (model.screen !== mod.screen || model.boardLinkProblem) { if (this.ready && !this.shellOnly && typeof AppModules === "function" && !AppModules.forScreen(model.screen)) this.rememberReturn?.(); model.openScreen(mod.screen); return true; }
        return changed;
      }
      if (screen === null) return false; // startup at /: the usual start screen
      const target = AppController.HISTORY_SCREENS.has(screen) ? screen : "home";
      if (model.screen === target && !model.boardLinkProblem) return false;
      model.openScreen(target); return true;
    }
    const hit = id ? model.findBoardByLink(id) : null;
    if (!hit) { const problem = id ? "missing" : "invalid"; if (model.boardLinkProblem === problem) return false; model.boardLinkProblem = problem; return true; }
    const same = model.screen === "board" && model.board === hit.board && model.workspace === hit.workspace && !model.boardLinkProblem;
    if (!same) model.openBoard(hit.board.id, hit.workspace.id);
    const changed = this.applyViewParam({ history: screen !== null }) || !same;
    return this.applyRecordParam(hit) || changed; // ?record= (a record located from search): located again, or its reveal ends
  }
  // ?view=view_… on a board link opens that saved view. A view that no longer exists, or someone else's personal view,
  // opens Main Table with a note (the board itself still opens). On Back/Forward, no ?view= means Main Table.
  applyViewParam({ history = false } = {}) {
    const model = this.model, token = new URLSearchParams(window.location.search).get("view");
    if (!model.board) return false;
    if (!token) { if (history && model.activeView) { model.openMainTable(); return true; } return false; }
    const v = model.viewByLinkId(token);
    if (!v) { setTimeout(() => this.view.toast("That view isn't available: it was deleted, or it is someone's personal view. Showing Main Table."), 0); if (model.activeView) { model.openMainTable(); return true; } return false; }
    // Already open (compared by server ID: a view saved meanwhile may carry its local or its server ID): unsaved changes stay.
    if (model.activeView && (model.activeView === v || model.serverId(model.activeView.id) === model.serverId(v.id))) return false;
    model.applyView(v.id); return true;
  }
  // A saved view's shareable address: the board link with ?view= and the view's server ID (null until the view is saved).
  viewLinkFor(board, v) {
    const link = this.boardLinkFor(board), id = v ? this.model.serverId(v.id) : "";
    return link && /^view_[A-Za-z0-9]{6,40}$/.test(id) ? `${link}?view=${encodeURIComponent(id)}` : null;
  }
  // Back/Forward. A fragment link (#main) also fires popstate; then the address still matches the screen and nothing happens.
  onBoardHistory(event) {
    if (!this.ready || !this.boardLinksEnabled || !this.signedIn) return;
    // Back/Forward to a JARC address while only the module is loaded: JARC's data first.
    if (this.shellOnly && typeof AppModules === "function" && !AppModules.forPath(window.location.pathname)) { this.loadJarc().then((ok) => { if (ok) { this.applyBoardUrl({ screen: event.state?.jarcScreen || "home" }); this.view.closeOverlay(); this.update(); } }); return; }
    if (!this.applyBoardUrl({ screen: event.state?.jarcScreen || "home" })) return;
    this.view.closeOverlay(); this.update();
  }
  // After each render: the address follows the open board. A new board or screen adds a history entry (pushState); the first
  // render, and moving between screens that share "/", only update the current entry (replaceState). A board link that didn't open
  // keeps its address, so the person can see what was asked for.
  syncBoardUrl() {
    if (!this.ready || !this.boardLinksEnabled || !this.signedIn || this.model.boardLinkProblem) return;
    const model = this.model, start = this.boardUrlStart, replaceOnce = this.replaceUrlOnce; this.boardUrlStart = false; this.replaceUrlOnce = false; // replaceOnce: openSearchResult (fromUrl)
    let wanted = "/", fabricSearch = null;
    const mod = typeof AppModules === "function" ? AppModules.active(this) : (model.screen === "fabric" && this.fabric?.visible ? { urlFor: (c) => c.fabric.urlFor() } : null);
    const people = model.screen === "employees" && this.employees && typeof EmployeesPanel === "function";
    if (people) { const u = this.employees.urlFor(); wanted = u.path; fabricSearch = u.search; }
    else if (mod) { const u = mod.urlFor(this); wanted = u.path; fabricSearch = u.search; }
    else if (model.screen === "board" && model.board) { const link = this.boardLinkFor(model.board); if (!link) return; wanted = new URL(link).pathname; }
    // ?view= follows the open saved view (a view not saved yet has no server ID: the address names the board only).
    const params = new URLSearchParams(this.fabric && FabricDataPanel.parsePath(window.location.pathname) !== undefined ? "" : window.location.search), viewId = model.screen === "board" && model.activeView ? model.serverId(model.activeView.id) : "";
    if (/^view_[A-Za-z0-9]{6,40}$/.test(viewId)) params.set("view", viewId); else params.delete("view");
    // ?record= follows the record located from search (recordParamFor). Gaining it is a navigation (a history entry, so Back
    // returns to where the person was); losing it on the same page (Back to view, a filter change) replaces the entry.
    const record = model.screen === "board" && model.board ? this.recordParamFor(model) : null;
    if (record) params.set("record", record); else params.delete("record");
    const search = fabricSearch ?? (params.toString() ? `?${params}` : "");
    // Fabric Data: the same page spelled differently (percent-encoding, the old /fabric/sales-lines) is rewritten in place, and a
    // filter change replaces the entry: neither adds to the history.
    const here = window.location.pathname === "/index.html" ? "/" : window.location.pathname, fabricHere = fabricSearch !== null && (people ? EmployeesPanel.samePath(here, wanted) : FabricDataPanel.samePath(here, wanted));
    const state = { jarcScreen: model.screen };
    if (here === wanted && window.location.search === search) { if (window.history.state?.jarcScreen !== state.jarcScreen) window.history.replaceState(state, "", window.location.href); return; }
    // The address already names this board another way (an older link by server ID, upper case, a trailing slash): it becomes
    // the canonical link in place, without a new history entry. Another view of the same board adds a history entry.
    const token = AppController.boardIdInPath(here), same = here !== wanted && model.screen === "board" && token && model.findBoardByLink(token)?.board === model.board;
    const was = new URLSearchParams(window.location.search), dropped = here === wanted && !record && was.has("record") && (was.delete("record"), was.toString() === params.toString());
    window.history[start || same || fabricHere || dropped || replaceOnce ? "replaceState" : "pushState"](state, "", `${wanted}${search}`);
  }
  // Microsoft sign-in screens: "signed-out" | "expired" | "denied" | "error". Shown instead of the app.
  // Someone may use the app now: signed in, and no sign-in gate (an expired, denied or signed-out session) is shown.
  // No auth object at all (only a stand-in controller in a test; the app sets one in its constructor) counts as signed out.
  get signedIn() { return Boolean(this.auth?.authenticated) && !this.entraGate; }
  // FU-LOCK-IN-FLIGHT: Microsoft's sign-in screen is covering the page (the condition update() draws it on). Never true with the
  // temporary sign-in, whose page isn't reloaded by signing in: there a late answer is told as before.
  get behindSignIn() { return Boolean(this.entra && (this.entraGate || !this.auth?.authenticated)); }
  // A gate means the person's session ended: search results, recents and filters of the Command Center are dropped
  // before the gate shows, so the next person at this computer can't open them.
  // Inside OneJarc's frame a screen that offers "Sign in with Microsoft" also gets that sign-in ready (EntraAuth.prepareFrameSignIn),
  // so the click can open the pop-up at once; options.prepare === false skips it (an automatic sign-in is starting).
  showEntraGate(state, options = {}) {
    // FU-LOCK-IN-FLIGHT: a mandatory screen (expired, denied, pending, error) drops the Lock note for good; the Lock screen keeps it.
    if (state !== "signed-out") this.lockSaving = null;
    this.entraGate = state; this.stopBackground(); this.command?.reset(); this.fabric?.forget(); this.employees?.forget(); if (typeof FilterValuePicker === "function") FilterValuePicker.forget(); this.clearModuleReturn?.(); this.navOpen = false; this.applyNav(); this.view.renderEntraGate(state, this.model, { saving: state === "signed-out" ? this.lockSavingState() : "", ...options });
    if (options.prepare !== false && ["signed-out", "expired", "error"].includes(state)) this.entra?.prepareFrameSignIn?.();
  }
  // Inside OneJarc's frame signIn resolves with an outcome instead of leaving the page (EntraAuth.signInInFrame): Microsoft needs
  // the person, or they closed the pop-up → back to where they were (the sign-in screen, or the app for an administrator's
  // "Sign in again"). A signed-in outcome reloads the page.
  entraSignIn(options) {
    this.view.renderEntraGate(this.entraGate || "signed-out", this.model, { busy: true });
    this.entra.signIn(options).then((result) => {
      if (result?.outcome !== "needs-click" && result?.outcome !== "cancelled") return;
      if (this.signedIn) { this.update(); this.entra.prepareFrameSignIn?.(); } else this.showEntraGate(this.entraGate || "signed-out");
    }).catch(() => this.showEntraGate("error", { message: this.entra.framed
      ? "Microsoft sign-in didn't finish. If your browser blocked a pop-up, allow pop-ups for this site, then try again."
      : "Microsoft sign-in couldn't start. Check your connection, then try again." }));
  }
  // P4-0: a sensitive administrator write answered 403 REAUTH_REQUIRED (the JARC.Admin sign-in is too old). The session stays
  // valid, so nothing is closed: one toast at a time offers "Sign in again" (the usual Microsoft sign-in, which comes back to this
  // page). Never automatic, nothing stored, nothing retried.
  offerReauth() {
    if (!this.entra || this.entraGate || this.reauthToast?.isConnected) return;
    this.reauthToast = this.view.toast(StorageError.describe(StorageError.CODES.REAUTH_REQUIRED).message, { label: "Sign in again", onClick: () => { this.reauthToast = null; this.entraSignIn(); } });
    this.entra.prepareFrameSignIn?.(); // inside OneJarc's frame: the toast's click opens the pop-up at once
  }
  // Resource mode: re-render after records load or server IDs replace temporary ones, but never under an open
  // dialog (it re-renders when the dialog closes) or while a field is being edited (the next update shows it; old
  // temporary IDs on the page still resolve through the model, so nothing breaks in the meantime).
  // A new record's Record ID cell says "Saving…" until the server gives it its permanent ID. Fill those cells in at once, even
  // while someone is still typing (a full redraw waits until they stop).
  patchRecordIds() {
    if (!this.model.recordIdShown) return;
    for (const cell of this.root.querySelectorAll("tr[data-record-context] td.record-id-cell .record-id-pending")) {
      const td = cell.closest("td"), tr = td.closest("tr"), row = this.model.rows.find((r) => r.id === this.model.idOf(tr.dataset.recordContext));
      if (row && this.model.recordIdOf(row)) td.outerHTML = this.view.recordIdCell(row, this.model);
    }
  }
  refreshWhenIdle() {
    if (!this.ready || !this.auth.authenticated) return;
    const active = document.activeElement, overlay = this.root.querySelector("#overlay-root");
    // T2: the Quick filters panel stays open while the board behind it follows the choices (and live changes); it is drawn again
    // where it was (scroll positions and focus kept).
    if (!this.navOpen && !this.tapping && this.quickFilters?.isOpen() && overlay?.children.length === 1) { const saved = this.quickFilters.snapshot(); this.update(); this.quickFilters.refresh(saved); return; }
    if (this.navOpen || this.tapping || overlay?.children.length || (active && this.root.contains(active) && active.matches('input:not([type="checkbox"]),textarea,select'))) { this.pendingRefresh = true; return; }
    this.update();
  }
  togglePanel(name, opener) { const root=document.querySelector("#overlay-root"); if(root?.dataset.open===name){this.view.closeOverlay();return false;} opener(); const next=document.querySelector("#overlay-root"); if(next)next.dataset.open=name; return true; }
  markPanel(name) { const root=document.querySelector("#overlay-root"); if(root)root.dataset.open=name; }

  // ---- Navigation drawer (tablets and phones, ≤1024 px): the menu button opens and closes it (it stays above the
  // drawer and shows ✕ while open); a tap anywhere outside, Escape, choosing anything in it, or any dialog opening
  // also closes it. The state lives here, not
  // in the DOM, so re-renders keep it; the page behind doesn't scroll while it is open.
  static DRAWER_QUERY = "(max-width: 1024px)";
  setupNavDrawer() {
    this.navOpen = false; this.tapping = false;
    this.drawerMedia = window.matchMedia ? window.matchMedia(AppController.DRAWER_QUERY) : null;
    this.drawerMedia?.addEventListener?.("change", () => { if (!this.drawerMedia.matches && !this.inModule) this.setNav(false, { restoreFocus: false }); });
    let release = null;
    const endTap = (delay) => { clearTimeout(release); release = setTimeout(() => { this.tapping = false; this.flushRefresh(); }, delay); };
    document.addEventListener("pointerdown", () => { clearTimeout(release); this.tapping = true; }, true);
    document.addEventListener("pointerup", () => endTap(400), true);       // fallback when no click follows (scroll)
    document.addEventListener("pointercancel", () => endTap(0), true);
    document.addEventListener("click", () => endTap(0));                   // after the app has handled the tap
    // A tap anywhere outside the drawer closes it (the backdrop, or a quiet part of the top bar).
    this.root.addEventListener("click", (event) => { if (this.navOpen && !event.target.closest('#sidebar,[data-action="toggle-nav"]')) this.setNav(false); });
  }
  setNav(open, { restoreFocus = true } = {}) {
    // An app module shows primary navigation as a drawer on every width (it has no sidebar column).
    open = Boolean(open) && Boolean((this.drawerMedia ? this.drawerMedia.matches : true) || this.inModule);
    const changed = open !== this.navOpen;
    this.navOpen = open; this.applyNav();
    if (!changed) return;
    if (open) this.root.querySelector("#sidebar nav button")?.focus({ preventScroll: true });
    else {
      const toggle = this.root.querySelector('[data-action="toggle-nav"]'), active = document.activeElement;
      if (restoreFocus && (!active || active === document.body || this.root.querySelector("#sidebar")?.contains(active) || active.matches?.(".nav-backdrop"))) toggle?.focus({ preventScroll: true });
      this.flushRefresh();
    }
  }
  applyNav() {
    const open = Boolean(this.navOpen);
    this.root.querySelector("#sidebar")?.classList.toggle("open", open);
    document.documentElement.classList.toggle("nav-drawer-open", open);
    const toggle = this.root.querySelector('[data-action="toggle-nav"]');
    if (toggle) { toggle.setAttribute("aria-expanded", String(open)); toggle.setAttribute("aria-label", open ? "Close navigation" : "Open navigation"); }
  }
  // Scroll positions (page and the records table) survive a re-render.
  // App modules scroll inside their own regions ([data-module-scroll], or a module app's body: the People directory's
  // #employees-body), by its data-focus-key or position, never the page.
  static MODULE_SCROLL = "[data-module-scroll], [data-module-body] > .fx-app .fx-app__body";
  scrollState() { const wrap = this.root.querySelector(".table-wrap"), inner = [...(this.root.querySelectorAll?.(AppController.MODULE_SCROLL) || [])].map((el, i) => [el.dataset.focusKey || el.id || String(i), el.scrollLeft, el.scrollTop]); return { x: window.scrollX, y: window.scrollY, left: wrap?.scrollLeft || 0, top: wrap?.scrollTop || 0, inner }; }
  restoreScroll(s) {
    if (!s) return; const wrap = this.root.querySelector(".table-wrap"); if (wrap) { wrap.scrollLeft = s.left; wrap.scrollTop = s.top; }
    if (s.inner?.length) { const els = [...this.root.querySelectorAll(AppController.MODULE_SCROLL)]; for (const [key, left, top] of s.inner) { const el = els.find((e, i) => (e.dataset.focusKey || e.id || String(i)) === key); if (el) { el.scrollLeft = left; el.scrollTop = top; } } }
    if (window.scrollX !== s.x || window.scrollY !== s.y) window.scrollTo(s.x, s.y);
  }
  // The focused button, described so the same control can be focused again after a re-render.
  focusedControl() {
    const active = document.activeElement;
    if (!active || !this.root.contains(active) || !active.dataset?.action || active.matches("input,textarea,select")) return null;
    // data-place tells apart controls with the same action (the three search controls: sidebar, top bar, Home).
    return ["action", "id", "place", "screen", "board", "workspace"].map((k) => active.dataset[k] === undefined ? "" : `[data-${k}="${CSS.escape(active.dataset[k])}"]`).join("");
  }
  refocus(selector) {
    if (!selector || (document.activeElement && document.activeElement !== document.body)) return;
    this.root.querySelector(selector)?.focus({ preventScroll: true });
  }
  flushRefresh() { if (this.pendingRefresh && !this.navOpen && !this.tapping) { this.pendingRefresh = false; this.refreshWhenIdle(); } }

  // With no workspaces (a new shared database) the full layout is shown, but most actions need a workspace. These work
  // without one; anything else opens "Create workspace" instead of acting on a workspace that doesn't exist.
  static READ_ONLY_BLOCKED = new Set(["add-column","add-column-right","column-picker-choose","column-settings","edit-column-description","change-column-type","toggle-column-multiple","add-group-column","add-group-form","cell-open","set-cell-option","inline-add","open-form","new-item","import","choose-import-file","duplicate-record","duplicate-column","delete","archive-item","pin-item","rename-column","edit-column-options","column-editor","edit-description","manage-groups","request-delete-column","request-delete-group","move-record-board","move-column","edit","files-input","request-remove-file","board-title-inline"]);
  static NO_WORKSPACE_ACTIONS = new Set(["create-workspace","close-overlay","nav","module-exit","toggle-nav","collapse-nav","toggle-workspace-section","command-palette","run-command","retry-save","dismiss-hint","notifications","notification-filter","mark-notifications","profile-menu","profile-settings","developer","choose-avatar","remove-avatar","settings","settings-section","setting","theme","shortcuts","request-logout","confirm-logout","lock-session"]);
  static NO_WORKSPACE_COMMANDS = new Set(["home","mywork","theme","settings","appearance","notifications","shortcuts"]);
  needsWorkspace(allowed) {
    if (this.model.workspaces.length || allowed) return false;
    this.view.closeOverlay(); this.view.showWorkspaceForm(); return true;
  }

  onClick(event) {
    // Ctrl/⌘ + click on a column header adds that column to the sort (again: reverses it). Never on a field in the header.
    if((event.ctrlKey||event.metaKey)&&!event.altKey&&this.signedIn&&this.model.screen==="board"){const th=event.target.closest?.(".editable-table thead th[data-column-key]");if(th&&!event.target.closest("input,select,textarea,.column-resizer")){event.preventDefault();this.addSortColumn(th.dataset.columnKey);return;}}
    const target = event.target.closest("[data-action]"); if (!target) return;
    const action = target.dataset.action;
    // Started at a module's own link: anything that needs JARC's data loads it first, then runs as usual.
    if (this.shellOnly && this.signedIn && !this.shellAction(action, target)) { this.loadJarc({ prefetch: action !== "module-exit" }).then((ok) => { if (ok) this.guard(() => this.onClick(event)); }); return; }
    if (action === "quick-search-open") { this.quickSearch?.openAt(Number(target.dataset.index)); return; }
    if (action === "entra-sign-in" && this.entra) { this.entraSignIn(); return; }
    if (action === "entra-sign-out" && this.entra) { this.command?.reset(); if (this.quickSearch) { this.quickSearch.all = null; this.quickSearch.items = []; } this.clearModuleReturn(); this.view.renderEntraGate(this.entraGate || "signed-out", this.model, { busy: true, signingOut: true }); this.entra.signOut(); return; }
    if (window.jarcStorage?.connection === "offline" && ["cell-open","set-cell-option","inline-add","open-form","new-item","new-board","add-column","create-workspace","import"].includes(action)) { this.view.toast(StorageError.describe(StorageError.CODES.OFFLINE).message); return; }
    if (action.startsWith("integration-") && this.integrations) { if (target.tagName !== "SELECT") this.integrations.onAction(action, target); return; }
    if (action.startsWith("health-") && this.health) { if (target.tagName !== "FORM") this.health.onAction(action, target); return; }
    // People directory: its own emp-* actions, and the explorer's fabric-* actions from inside #employees-root (or from its
    // saved-filter dialogs while the screen is open) go to its explorers, never to Fabric Data.
    if (this.employees && this.peopleAction(action, target)) { if (!["SELECT", "INPUT", "FORM"].includes(target.tagName)) this.employees.onAction(action, target, event); return; }
    if (action.startsWith("fabric-") && this.fabric) { if (!["SELECT", "INPUT", "FORM"].includes(target.tagName)) this.fabric.onAction(action, target, event); return; }
    if (action.startsWith("apitok-") && this.apiTokens) { if (!["SELECT", "INPUT", "FORM"].includes(target.tagName)) this.apiTokens.onAction(action, target); return; }
    if (action.startsWith("acct-") && this.accounts) { if (!["SELECT", "INPUT", "FORM"].includes(target.tagName)) this.accounts.onAction(action, target); return; }
    if ((action.startsWith("appearance-") || (["icon-picker", "icon-tab", "icon-choose"].includes(action))) && this.appearance) { if (target.tagName !== "INPUT") this.appearance.onAction(action, target); return; }
    if (action.startsWith("qf-") && this.quickFilters) { if (action !== "qf-search") this.quickFilters.onAction(action, target); return; } // T2 Quick filters panel (the Filter button stays its anchor)
    // T3: on phones Person, Hide and Group by are items of ⋯; what they open is placed (and focus returns) under ⋯.
    const fromOverflow = Boolean(target.closest?.("#overlay-root .view-overflow")) && (this.root.querySelector(".board-tools [data-action=view-overflow]") || null);
    if ((action.startsWith("group-") || action.startsWith("toolbar-")) && this.groupActions) { this.lastTrigger = fromOverflow || target; this.groupActions.onAction(action, target); return; }
    if (action.startsWith("xl-import-")) { if (target.tagName === "INPUT" && target.type !== "checkbox") return; if (this.imports?.enabled) this.imports.onAction(action, target); return; }
    if (action.startsWith("form-") && !["form-design-form", "form-fill-form"].includes(action)) { if (action === "form-menu") this.lastTrigger = target.closest(".view-overflow") ? (this.root.querySelector(".board-tools [data-action=view-overflow]") || target) : target; if (this.model.features?.nativeForms) { this.forms?.onAction(action, target); if (action === "form-menu") { const root = this.root.querySelector("#overlay-root"); if (root?.querySelector(".forms-menu")) root.dataset.open = "forms"; } } return; } // the menu is placed under its button (enhanceOverlay): T1 moved Forms into ⋯, so under ⋯
    if (action.startsWith("comment-") && this.comments && action !== "comment-input") { this.comments.onAction(action, target); return; }
    if (action.startsWith("conversion-") && this.conversionPanel) { this.conversionPanel.onAction(action, target); return; }
    if (action.startsWith("cc-") && this.command) { if (target.tagName !== "SELECT" && target.tagName !== "INPUT") this.command.onAction(action, target); return; }
    if (action === "drawer-tab") { this.view.selectDrawerTab(target.dataset.tab); if (target.dataset.tab === "updates") document.querySelector('#overlay-root textarea[data-role="new"]')?.focus(); return; }
    if (action === "open-updates") { const row = this.model.rows.find((r) => String(r.id) === String(this.model.idOf(target.dataset.id))); if (row) this.view.showRecordForm(this.model, row, { tab: "updates" }); return; }
    // Boards synchronized from monday.com are read-only (the server refuses changes too; this avoids starting them).
    if (this.model.screen === "board" && this.model.board?.source?.readOnly && AppController.READ_ONLY_BLOCKED.has(action)) { this.view.toast("This board is synced from monday.com and is read-only"); return; }
    if(action==="login-theme-choice"){this.model.updateSetting("theme",target.dataset.theme);this.view.applyDisplay(this.model);this.root.querySelectorAll('[data-action="login-theme-choice"]').forEach(button=>button.setAttribute('aria-pressed',String(button.dataset.theme===target.dataset.theme)));return;}
    this.lastTrigger=fromOverflow||target;
    // On a desktop the menu button only shows while the sidebar is collapsed (there is no icon rail): it brings the sidebar back.
    if(action==="toggle-nav"&&!(this.drawerMedia?this.drawerMedia.matches:true)&&!this.inModule){if(document.body.classList.contains("nav-collapsed")){this.toggleSidebar();this.root.querySelector('#sidebar [data-action="collapse-nav"]')?.focus({preventScroll:true});}return;}
    if(action==="toggle-nav"){this.setNav(!this.navOpen);return;}
    // Choosing anything in the drawer (a screen, board, workspace, settings…) closes it first.
    if(this.navOpen&&target.closest("#sidebar")&&action!=="toggle-workspace-section")this.setNav(false,{restoreFocus:false});
    if(this.needsWorkspace(AppController.NO_WORKSPACE_ACTIONS.has(action)))return;
    if(action==="retry-save"){if(target.dataset?.state==="kept"||(target.dataset?.state==="conflict"&&!this.conflictState&&this.keptEdits?.length)){this.showUnsavedCreates();return;}if(target.closest("#overlay-root"))this.view.closeOverlay();this.retrySave();return;}
    if(typeof action==="string"&&action.startsWith("unsaved-")){this.unsavedAction(action,target.dataset.id);return;}
    if(typeof action==="string"&&action.startsWith("kept-edit-")){this.keptEditAction(action,target.dataset.id);return;}
    if(action==="retry-board-load"){this.model.ensureBoardRecords(this.model.board?.id);this.update();return;}
    if(action==="load-more-records"){this.model.ensureBoardRecords(this.model.board?.id,{more:true});return;}
    if(action==="view-load-more"){this.model.loadServerPage(null);return;}
    if(action==="view-retry"){this.model.serverView=null;this.update();return;}
    // T1: the advanced conditions open as a panel anchored to the toolbar's Filter ▾ (or the button that asked for them: the
    // view note's Edit conditions). From inside another panel (quick filters, a chip) it anchors to the ▾.
    if(action==="view-filter"){
      const toggle=this.root.querySelector(".board-tools [data-action=view-filter]"),anchor=target.closest?.("#overlay-root")||!target.isConnected?toggle:target;
      this.view.closeOverlay();this.filterDraft=JSON.parse(JSON.stringify(this.model.viewFilter||{op:"and",rules:[]}));this.view.showViewFilter(this.model,this.filterDraft,{anchor});
      const root=this.root.querySelector("#overlay-root");if(root)root.dataset.open="view-filter";toggle?.setAttribute("aria-expanded","true");return;
    }
    if(action==="view-filter-clear"){this.readFilterDraft();this.filterDraft={op:this.filterDraft?.op==="or"?"or":"and",rules:[]};this.view.showViewFilter(this.model,this.filterDraft);return;}
    // Apply (and then save, or switch to the quick filters): the same checks as the Apply button.
    if(action==="view-filter-save"||action==="view-filter-quick"){
      if(!this.checkFilterRows())return; // a value that can't be applied: the row says why, the panel stays open
      this.readFilterDraft();const done=this.finishFilterDraft();
      if(done.error){this.view.showViewFilter(this.model,this.filterDraft,{error:done.error});return;}
      this.model.setViewFilter(done.filter);this.view.closeOverlay();this.update();
      if(action==="view-filter-save"){if(this.model.viewChanged&&this.model.saveActiveView())this.view.toast("View saved");return;}
      const button=this.root.querySelector('.board-tools [data-action="toolbar-menu"][data-menu="filter"]');
      if(button){this.lastTrigger=button;this.togglePanel("toolbar-filter",()=>this.view.showToolbarMenu(this.model,"filter"));}
      return;
    }
    if(["view-filter-add","view-filter-remove","view-filter-add-group","view-filter-remove-group"].includes(action)){
      this.readFilterDraft();
      const path=(target.dataset.path||"r").split(".").slice(1).map(Number),at=(p)=>p.reduce((n,i)=>n?.groups?.[i],this.filterDraft),node=at(path);
      // A new condition starts with nothing chosen: a list condition ("is", "includes") shows an empty Value list (Apply leaves an
      // untouched one out, as it does an empty text), never a preselected "(empty)".
      const first=this.model.board.columns.find((c)=>c.type!=="group"&&c.type!=="mirror"),fresh=()=>{const cmp=first&&first.type!=="text"?this.view.constructor.filterCmpsFor(first.type)[0]:"in";return {key:first?.key,cmp,values:this.view.constructor.filterValueSource(first,cmp)?[]:[""]};};
      if(node&&action==="view-filter-add")(node.rules||=[]).push(fresh());
      if(node&&action==="view-filter-remove")node.rules.splice(Number(target.dataset.index),1);
      if(node&&action==="view-filter-add-group")(node.groups||=[]).push({op:"and",rules:[fresh()]});
      if(action==="view-filter-remove-group"&&path.length){const parent=at(path.slice(0,-1));parent?.groups?.splice(path.at(-1),1);}
      this.view.showViewFilter(this.model,this.filterDraft);return;
    }
    if(action==="rows-show-more"){this.view.showMoreRows(this.model,target.dataset.key,target.dataset.shown);this.update();return;}
    if(action==="dismiss-hint"){this.model.updateSetting("dismissedHint",true);this.update();return;}
    if(action==="toggle-home-archived"){this.model.updateSetting("homeArchived",!this.model.settings.homeArchived);this.update();return;}
    if(action==="home-create-record"||action==="home-import"){this.chooseBoardAction(action==="home-import"?"import":"record");return;}
    if(action==="choose-board-action"){this.model.openBoard(target.dataset.id,target.dataset.workspace);this.update();target.dataset.mode==="import"?this.view.showImport(this.model):this.view.showRecordForm(this.model);return;}
    if(action==="favorite-board"){this.view.closeOverlay();this.model.toggleFavorite(target.dataset.id);this.update();return;}
    // A chip: one condition of the filter (T1), or an older separate setting. Inside the quick panel the panel stays open.
    if(action==="remove-filter"){
      const key=target.dataset.key,inPanel=Boolean(target.closest?.("#overlay-root .quick-filter-panel"));
      if(key==="rule")this.model.removeTopRule(Number(target.dataset.index));
      else if(key==="group")this.model.removeTopGroup(Number(target.dataset.index));
      else if(key==="columnFilter")this.model.columnFilter=null;
      else this.model[key]=key==="status"?"All":key==="quickFilter"?"all":"";
      this.model.selected?.clear?.();this.update();
      if(inPanel){this.lastTrigger=this.root.querySelector('.board-tools [data-action="toolbar-menu"][data-menu="filter"]')||this.lastTrigger;this.view.showToolbarMenu(this.model,"filter");}
      return;
    }
    if(action==="clear-all-filters"){this.model.clearAllFilters();this.model.query="";this.model.selected?.clear?.();this.update();return;}
    if(action==="archive-workspace"){this.model.archiveWorkspace(target.dataset.id,target.dataset.archived==="1");this.update();this.view.showSettings(this.model,"workspace");return;}
    if(action==="restore-backup"){const backup=this.pendingBackup;this.runBusy(target,()=>{this.model.restoreBackup(backup);},()=>{this.pendingBackup=null;this.update();this.view.toast("Backup restored",true);});return;}
    if(action==="move-record-board"){this.view.overlay(`<div class="modal small-modal"><div class="modal-head"><h2>Move record to…</h2>${this.view.closeButton()}</div><p>Existing field values and missing columns will be preserved.</p><div class="choice-list">${this.model.workspaces.filter(w=>!w.archived).flatMap(w=>w.boards.filter(b=>!b.archived&&b.id!==this.model.board.id).map(b=>`<button data-action="confirm-move-record" data-id="${this.view.attr(target.dataset.id)}" data-board="${this.view.attr(b.id)}">${this.view.escape(w.name)} / ${this.view.escape(b.name)}</button>`)).join("")||"<p>Create another board first.</p>"}</div></div>`);return;}
    if(action==="confirm-move-record"){const moved=this.model.moveRecordToBoard(target.dataset.id,target.dataset.board);this.update();this.view.toast(typeof moved==="string"?`Record not moved: ${moved}`:"Record moved");return;}
    if(action==="adjacent-record"){const list=this.model.displayRows;/* the rows on screen (a revealed search result included): navigation, not a bulk action */const index=list.findIndex(r=>r.id===this.model.idOf(target.dataset.id));const row=list[(index+Number(target.dataset.direction)+list.length)%list.length];if(row)this.view.showRecordForm(this.model,row);return;}
    if(["rename-board","duplicate-board","delete-board","archive-board","move-board","favorite-board","open-board"].includes(action)&&this.boardMenuWorkspace){this.model.currentWorkspaceId=this.boardMenuWorkspace;this.boardMenuWorkspace=null;}
    if (action === "toggle-password") { const input=document.querySelector('[name="password"]'); const showing=input.type === "text"; input.type=showing?"password":"text"; target.textContent=showing?"Show":"Hide"; target.setAttribute("aria-label",showing?"Show password":"Hide password"); target.setAttribute("aria-pressed",String(!showing));input.focus(); }
    if (action === "nav") { const mod = typeof AppModules === "function" ? AppModules.forScreen(target.dataset.screen) : null; if (mod) this.enterModule(mod.id); else this.model.openScreen(target.dataset.screen); this.update(); }
    if (action === "module-exit") { this.view.closeOverlay(); this.exitModule(); this.update(); return; }
    if (action === "open-board") { this.view.closeOverlay();this.model.openBoard(target.dataset.id); this.update(); }
    if (action === "open-record-board") { this.model.openBoard(target.dataset.board,target.dataset.workspace); this.update(); }
    if (action === "collapse-nav") { document.body.classList.toggle("nav-collapsed"); window.jarcStorage.setPreference("navCollapsed",document.body.classList.contains("nav-collapsed")?"1":"0"); if(document.body.classList.contains("nav-collapsed"))this.root.querySelector('.topbar [data-action="toggle-nav"]')?.focus({preventScroll:true}); }
    if (action === "toggle-workspace-section") { document.body.classList.toggle("workspace-section-collapsed"); const collapsed=document.body.classList.contains("workspace-section-collapsed"); window.jarcStorage.setPreference("workspaceSectionCollapsed",collapsed?"1":"0"); if(!collapsed)this.view.play(this.root.querySelector(".sidebar .nav-tree"),"section-reveal"); }
    if (action === "workspace-menu") this.togglePanel("workspace",()=>this.view.showWorkspaceMenu(this.model));
    if (action === "create-workspace") this.view.showWorkspaceForm();
    if (action === "record-menu") this.togglePanel(`record-${target.dataset.id}`,()=>this.view.showRecordMenu(this.model.rows.find((row)=>row.id===this.model.idOf(target.dataset.id)),this.model));
    // Copy board link (board header and board menus): this site's /boards/{id} address of that board.
    if (action === "copy-board-link") { this.view.closeOverlay(); const id=this.model.idOf(target.dataset.id), board=this.model.workspaces.flatMap((w)=>w.boards).find((b)=>b.id===id), link=this.boardLinkFor(board); if(link)this.copyText(link,"Board link"); else this.view.toast("This board is still being saved"); return; }
    // Record ID (the system column): copy it, its header menu, and hiding or showing it for this person.
    if (action === "copy-record-id") { this.view.closeOverlay(); const row=this.model.rows.find((r)=>r.id===this.model.idOf(target.dataset.id)), id=this.model.recordIdOf(row); if(id)this.copyText(id,"Record ID"); else this.view.toast("This record is still being saved"); return; }
    if (action === "record-id-menu") { this.togglePanel("column-menu-record-id",()=>this.view.showRecordIdMenu(this.model)); return; }
    if (action === "record-id-visibility") { this.model.updateSetting("hideRecordId",target.dataset.show!=="1"); this.view.closeOverlay(); this.update(); this.view.toast(target.dataset.show==="1"?"Record ID shown":"Record ID hidden. Show it again from Columns."); return; }
    if (action === "switch-workspace") { this.model.switchWorkspace(target.dataset.id); this.view.closeOverlay(); this.update(); }
    if(action==="board-menu"){this.boardMenuWorkspace=target.dataset.workspace||this.model.currentWorkspaceId;const ws=this.model.workspaces.find(w=>w.id===this.boardMenuWorkspace);this.togglePanel(`board-${target.dataset.id}`,()=>this.view.showBoardMenu(ws.boards.find(b=>b.id===target.dataset.id),{current:target.dataset.current==="1",archivedCount:this.model.archivedCount}));}
    if (action === "new-board") this.view.showBoardForm(null);
    if (action === "rename-board") this.view.showBoardForm(this.model.workspace.boards.find((board) => board.id === target.dataset.id));
    if (action === "duplicate-board") { this.model.duplicateBoard(target.dataset.id); this.view.closeOverlay(); this.update(); this.view.toast("Board duplicated"); }
    if (action === "delete-board") { const board=this.model.workspaces.flatMap((w)=>w.boards).find((x)=>String(x.id)===String(target.dataset.id)), files=board?.columns?.some((c)=>c.type==="files"), links=board&&this.model.deletionTouchesLinks(board.id,{board:true}); this.view.showConfirm("Delete board?",`${files?"The board and its records will be removed, and files in its Files columns are deleted permanently. Undo can restore the board but not the files.":"The board and its records will be removed. You can still use Undo afterward."}${links?" "+AppController.BOARD_LINKS_NOTE:""}`,"confirm-delete-board",target.dataset.id); }
    if (action === "confirm-delete-board") this.deleteBoard(target.dataset.payload,target);
    if (action === "archived-view") { this.view.closeOverlay(); this.model.resetMainView(); this.model.currentView="table"; this.model.showArchived=true; this.model.selected.clear(); this.update(); }
    // ---- Views (Phase 5)
    if (action === "main-table") { this.view.closeOverlay(); this.model.openMainTable(); this.update(); return; }
    if (action === "open-view") { this.view.closeOverlay(); this.model.applyView(target.dataset.id); this.update(); return; }
    if (action === "views-menu") { this.togglePanel("views-menu",()=>this.view.showViewsMenu(this.model)); return; }
    if (action === "new-view") { this.view.showNewView(this.model,target.dataset.type); return; }
    if (action === "view-menu") { this.togglePanel(`view-${target.dataset.id}`,()=>this.view.showViewMenu(this.model,target.dataset.id)); return; }
    if (action === "duplicate-view") { this.view.closeOverlay(); const copy=target.dataset.id?this.model.duplicateView(target.dataset.id):this.model.createView(this.model.uniqueViewName("Main Table copy"),"table"); if(copy){this.update();this.view.toast(`View "${copy.name}" created`);} return; }
    if (action === "column-picker") { this.togglePanel("column-picker",()=>this.view.showColumnPicker(this.model)); return; }
    if (action === "rename-view") { this.view.showRenameView(this.model,target.dataset.id); return; }
    if (action === "request-delete-view") { const v=this.model.board.savedViews.find((x)=>String(x.id)===String(target.dataset.id)); if(v)this.view.showConfirm(`Delete the "${v.name}" view?`,"The view is removed for everyone on this board. Its records are not affected.","confirm-delete-view",String(v.id),"Delete view"); return; }
    if (action === "confirm-delete-view") { this.model.deleteView(target.dataset.payload); this.view.closeOverlay(); this.update(); this.view.toast("View deleted"); return; }
    if (action === "save-active-view") { if(this.model.saveActiveView()){this.view.closeOverlay();this.update();this.view.toast("View saved");} return; }
    if (action === "revert-view") { this.view.closeOverlay(); if(this.model.revertActiveView()){this.update();this.view.toast("Back to the saved view");} return; }
    if (action === "view-personal") { this.view.closeOverlay(); const personal=target.dataset.personal==="1"; if(this.model.setViewPersonal(target.dataset.id,personal)){this.update();this.view.toast(personal?"Only you can see this view now":"Everyone on this board can see this view now");} return; }
    if (action === "copy-view-link") { this.view.closeOverlay(); const v=this.model.board?.savedViews.find((x)=>String(x.id)===String(this.model.idOf(target.dataset.id))), link=this.viewLinkFor(this.model.board,v); if(link)this.copyText(link,"View link"); else this.view.toast("This view is still being saved"); return; }
    // New record: quick create (the name, the group, and only what the board requires). The full form stays one click away.
    if (["open-form","new-item"].includes(action)) this.showQuickCreate();
    if (action === "quick-create-more") { const form=target.closest("form"); const name=String(form?.elements.serial?.value||"").trim(), group=form?.elements.group?.value||""; this.view.closeOverlay(); this.view.showRecordForm(this.model,null,{prefill:{serial:name,...(group&&this.model.activeGroups.includes(group)?{[this.model.groupField]:group}:{})}}); return; }
    if (action === "edit") this.view.showRecordForm(this.model,this.model.rows.find((row)=>row.id===this.model.idOf(target.dataset.id)));
    if (action === "open-linked-record") { this.openLinkedRecord(target); return; }
    if (action === "linked-record-back") { const row=this.model.rows.find((r)=>String(r.id)===String(target.dataset.id)); if(row)this.view.showRecordForm(this.model,row); else this.view.closeOverlay(); return; }
    if (action === "open-linked-board") { const board=this.model.workspaces.flatMap((w)=>w.boards).find((b)=>String(this.model.serverId(b.id))===String(target.dataset.board)); this.view.closeOverlay(); if(board){this.model.openBoard(board.id);this.update();} return; }
    if (action === "connect-more") { this.searchConnect(this.connectDraft?.query||"",{more:true}); return; }
    if (action === "duplicate-record") { const id=this.model.duplicateRecord(target.dataset.id); this.update(); if(id)this.focusItem(id); this.view.toast("Item duplicated"); }
    if (action === "pin-item") { this.model.togglePin(target.dataset.id); this.update(); this.view.toast("Pin updated"); }
    if (action === "archive-item") { const row=this.model.rows.find((item)=>item.id===this.model.idOf(target.dataset.id)); const archive=!row.archived; this.model.archiveItem(target.dataset.id,archive); this.update(); this.view.toast(archive?"Record archived":"Record restored",true); }
    if (action === "delete") this.requestDeleteRecords([this.model.idOf(target.dataset.id)]);
    if (action === "delete-selected") { const ids=[...this.model.selected]; if(ids.length>=10){this.pendingBulkDelete=ids;this.deleteFileInfo(ids).then(({files,unknown})=>this.view.showBulkDeleteConfirm(ids.length,files||(unknown?-1:0)));} else this.requestDeleteRecords(ids); return; }
    // ---- Phase 6 bulk actions (Shift-click selects a range).
    if (action === "select") { const id=this.model.idOf(target.dataset.id); if(event.shiftKey&&this.lastSelected!==undefined&&this.lastSelected!==null&&this.model.visibleRows.some((r)=>r.id===this.lastSelected)){const n=this.model.selectRange(this.lastSelected,id,target.checked);if(n&&target.checked&&this.model.serverView&&!this.model.serverViewComplete)this.view.toast(`${n.toLocaleString()} loaded record${n===1?"":"s"} selected. Records still loading aren't included. Use Select all for the whole view.`);} else if(target.checked)this.model.selected.add(id); else this.model.selected.delete(id); this.lastSelected=id; this.update(); return; }
    if (action === "bulk-archive" || action === "bulk-restore") { const n=this.model.bulkArchive([...this.model.selected],action==="bulk-archive"); this.update(); if(n)this.view.toast(`${n} record${n===1?"":"s"} ${action==="bulk-archive"?"archived · restore them from Archived records":"restored"}`,true); return; }
    if (action === "bulk-duplicate") { const ids=this.model.bulkDuplicate([...this.model.selected]); this.update(); if(ids.length)this.view.toast(`${ids.length} record${ids.length===1?"":"s"} duplicated (files are not copied)`,true); return; }
    // Every selected record, including any a later search or filter has hidden: the count on the bar is what's exported.
    if (action === "bulk-export") { this.exportCsv(this.model.rows.filter((r)=>this.model.selected.has(r.id)),"Selection exported"); return; }
    if (action === "bulk-move") { this.togglePanel("bulk-move",()=>this.view.showMoveTargets(this.model)); return; }
    if (action === "apply-bulk-move") { const board=this.model.workspaces.flatMap((w)=>w.boards).find((b)=>String(b.id)===target.dataset.board); const n=this.model.bulkMove([...this.model.selected],target.dataset.board); this.view.closeOverlay(); this.update(); if(n)this.view.toast(`${n} record${n===1?"":"s"} moved to ${board?.name||"the board"}`,true); return; }
    if (action === "confirm-paste") { this.view.closeOverlay(); this.applyPaste(); return; }
    if (action === "drawer-files") { this.view.closeOverlay(); this.lastTrigger=this.cellButton(target.dataset.id,target.dataset.field)||this.lastTrigger; this.openFiles(target.dataset.id,target.dataset.field); return; }
    if (action === "confirm-delete-records") this.deleteRecords(target.dataset.payload.split(",").map((id)=>this.model.idOf(id)),target);
    if (action === "clear-selection") { this.model.selected.clear(); this.update(); }
    if(action==="sort"){this.openSortPanel(target);return;}
    if(["sort-add-level","sort-remove-level","sort-move-level","sort-clear","sort-save"].includes(action)){this.onSortPanel(action,target);return;}
    if (action === "group") { if(!this.model.groupColumn){this.togglePanel("group-help",()=>this.view.showGroupHelp());return;} this.model.grouped = !this.model.grouped; this.update(); }
    if (action === "clear-filters") { this.model.resetMainView(); this.update(); }
    if (action === "toggle-favorite") { this.model.toggleFavorite(this.model.currentBoardId); this.update(); this.view.toast(this.model.board.favorite?"Board added to favorites":"Board removed from favorites"); }
    if (action === "edit-description") this.view.showDescription(this.model);
    if (action === "board-about" && this.model.board) { this.lastTrigger = target.closest("#overlay-root") ? (this.root.querySelector('.topbar [data-action="board-menu"]') || target) : target; this.view.showBoardAbout(this.model); return; }
    if (action === "undo") { const label=this.model.undo(); this.update(); this.view.toast(label); }
    if (action === "manage-groups") this.view.showGroupManager(this.model);
    if (action === "save-group") { const input=target.closest(".manager-row").querySelector('[data-role="group-name"]'); if (input.value !== target.dataset.old) { this.model.renameGroup(target.dataset.old,input.value); this.view.showGroupManager(this.model); } }
    if (action === "request-delete-group") { const fallback=this.model.board.groups.find((group)=>group!==target.dataset.group); this.view.showConfirm("Delete group?",`Items in ${target.dataset.group} will move to ${fallback}.`,"confirm-delete-group",target.dataset.group); }
    if (action === "confirm-delete-group") { const name=target.dataset.payload, fallback=this.model.board.groups.find((group)=>group!==name); this.runBusy(target,()=>this.model.deleteGroup(name,fallback),()=>{this.view.closeOverlay();this.update();this.view.toast("Group deleted");}); }
    if (action === "manage-columns") this.togglePanel("columns",()=>this.view.showColumnManager(this.model));
    // Column System C1: the Add Column picker, its "to the right" form, the menu's pages and the settings panel.
    // Back from a setup step (Connect / Mirror) returns to the picker it came from, still "to the right" of its column.
    if (action === "add-column") { const after=target.dataset.insertAfter||""; if(after&&this.model.board?.columns.some((c)=>c.key===after)){this.view.closeOverlay();this.openColumnPicker(this.root.querySelector(`.editable-table thead th[data-column-key="${CSS.escape(after)}"]`),{insertAfter:after});return;} this.openColumnPicker(target); return; }
    if (action === "add-column-right") { const key=target.dataset.key; this.view.closeOverlay(); this.openColumnPicker(this.root.querySelector(`.editable-table thead th[data-column-key="${CSS.escape(key)}"]`),{insertAfter:key}); return; }
    if (action === "column-picker-choose") { this.createColumnFromPicker(target.dataset.type,target); return; }
    if (action === "column-menu-page" || action === "change-column-type") { if(this.view.columnMenu&&document.querySelector("#overlay-root .column-menu-popover"))this.view.showColumnMenuPage(this.model,target.dataset.key,action==="change-column-type"?"type":"main"); else this.view.showColumnChooser(this.model,{mode:"change",key:target.dataset.key}); return; }
    if (action === "column-settings" || action === "column-editor") { this.togglePanel(`column-${target.dataset.key}`,()=>this.view.showColumnSettings(this.model,target.dataset.key)); return; }
    if (action === "edit-column-description") { this.view.showRenameColumn(this.model,target.dataset.key); requestAnimationFrame(()=>this.root.querySelector('#overlay-root [name="description"]')?.focus()); return; }
    if (action === "column-group-by") { this.model.groupBy=target.dataset.off?"":target.dataset.key; this.model.selected.clear(); this.view.closeOverlay(); this.update(); this.view.toast(target.dataset.off?"No longer grouped by this column":this.model.activeView?"Grouped in this view · save the view to keep it":"Grouped for you · not saved"); return; }
    if (action === "toggle-sticky-name") { const on=!this.model.settings.stickyFirstColumn; this.model.updateSetting("stickyFirstColumn",on); this.view.closeOverlay(); this.view.applyDisplay(this.model); this.update(); this.view.toast(on?"Record names stay in view as you scroll (for you, on every board)":"Record names scroll with the table"); return; }
    if (action === "move-column") { const moved=this.model.moveColumn(target.dataset.key,target.dataset.direction); this.view.showColumnEditor(this.model,target.dataset.key); this.markPanel(`column-${target.dataset.key}`); this.view.toast(moved?"Column moved":"The primary record column stays first"); }
    if (action === "preview-file") { const row=this.model.rows.find((r)=>r.id===this.model.idOf(target.dataset.id)), column=this.model.board.columns.find((c)=>c.key===target.dataset.field), file=this.model.attachments.get(target.dataset.file); if(row&&column&&file){this.view.showFilePreview(this.model,row,column,file);this.markPanel(`preview-${file.id}`);this.watchPreview();} return; }
    if (action === "download-file") { this.view.toast(`Downloading ${target.dataset.name||"file"}…`); return; } // the browser takes over (no preventDefault)
    if (action === "retry-attachments") { const id=String(this.model.serverId(this.model.board?.id)); this.model.attachmentErrors.delete(id); this.model.attachmentBoards.delete(id); this.ensureAttachments(); this.refreshFilesCells(); return; }
    if (action === "preview-zoom") { const body=document.querySelector("#overlay-root .file-preview-body"); if(body){const on=body.classList.toggle("is-zoomed");target.setAttribute("aria-pressed",String(on));target.querySelector("span").textContent=on?"Fit to window":"Actual size";} return; }
    if (action === "back-to-files") { this.view.closeOverlay(); this.openFiles(target.dataset.id,target.dataset.field); return; }
    if (action === "request-remove-file") { this.filesConfirm={cell:this.filesCellKey(target.dataset.id,target.dataset.field),id:target.dataset.file}; this.refreshFiles(target.dataset.id,target.dataset.field); return; }
    if (action === "cancel-remove-file") { this.filesConfirm=null; this.refreshFiles(target.dataset.id,target.dataset.field); return; }
    if (action === "confirm-remove-file") { target.disabled=true; this.removeFile(target.dataset.id,target.dataset.field,target.dataset.file); return; }
    if (action === "retry-upload" || action === "dismiss-upload") { const cell=this.filesCellKey(target.dataset.id,target.dataset.field), u=(this.uploads.get(cell)||[]).find((x)=>x.id===target.dataset.upload); if(u){ if(action==="retry-upload")this.startUpload(target.dataset.id,target.dataset.field,u); else this.uploads.set(cell,this.uploads.get(cell).filter((x)=>x!==u)); this.refreshFiles(target.dataset.id,target.dataset.field); } return; }
    if (action === "column-info") { this.togglePanel(`info-${target.dataset.key}`,()=>this.view.showColumnInfo(this.model,target.dataset.key)); return; }
    if (action === "column-width") { const column=this.model.board.columns.find((c)=>c.key===target.dataset.key); if(column)this.view.overlay(`<form class="modal small-modal" data-action="column-width-form"><div class="modal-head"><div><div class="eyebrow">${this.view.escape(column.label)}</div><h2>Column width</h2></div>${this.view.closeButton()}</div><input type="hidden" name="key" value="${this.view.attr(column.key)}"><label>Width in pixels<input name="width" type="number" min="100" max="600" step="10" required value="${Math.round(this.view.colWidth(column))}"></label><p class="field-note">Between 100 and 600. You can also drag the edge of the column header.</p><div class="modal-actions"><button type="button" class="button secondary" data-action="close-overlay">Cancel</button><button class="button primary">Save width</button></div></form>`); return; }
    if (action === "toggle-column-multiple") {
      const column=this.model.board.columns.find((c)=>c.key===target.dataset.key); if(!column)return;
      // With the server's conversion engine on, one ↔ several is a conversion job like any type change (ConversionPanel).
      if(this.conversionPanel?.available()&&this.conversionPanel.engineFor(this.model.board.id)!==false){this.conversionPanel.open(column,"dropdown",!column.multiple,target);return;}
      // With the server, several → one is checked on the whole board first (never the loaded rows).
      if(column.multiple&&typeof this.model.storage?.adapter?.previewColumnType==="function"){this.checkSingleValue(column,target);return;}
      const crowded=column.multiple?this.model.rows.filter((r)=>this.model.valueList(r[column.key]).length>1).length:0;
      if(crowded){this.view.showConfirm(`Allow one value in ${column.label}?`,`${crowded} record${crowded===1?" has":"s have"} several values. Each will keep only its first value.`,"confirm-column-single",column.key,"Keep first values");return;}
      this.conversionContext={column:column.label,target:column.multiple?"one value per cell":"several values per cell"};
      this.runBusy(target,()=>this.model.setColumnMultiple(column.key,!column.multiple)?undefined:false,()=>{this.view.closeOverlay();this.update();this.view.toast(column.multiple?`${column.label} allows several values`:`${column.label} allows one value`);});
      return;
    }
    if (action === "confirm-column-single") { const key=target.dataset.payload; this.conversionContext={column:this.model.board.columns.find((c)=>c.key===key)?.label||"",target:"one value per cell"}; this.runBusy(target,()=>this.model.setColumnMultiple(key,false)?undefined:false,()=>{this.view.closeOverlay();this.update();this.view.toast("Each record kept its first value");}); return; }
    if (action === "move-option-row") { const row=target.closest(".option-row"), sibling=target.dataset.direction==="up"?row.previousElementSibling:row.nextElementSibling; if(sibling){ if(target.dataset.direction==="up")sibling.before(row); else sibling.after(row); target.focus(); } return; }
    if (action === "duplicate-column") { const copy=this.model.duplicateColumn(target.dataset.key); this.view.closeOverlay(); this.update(); if(copy)this.view.toast("Column duplicated"); }
    if (action === "request-delete-column") {
      // Empty columns delete straight away (with Undo); columns holding data ask first and say how much.
      const column=this.model.board.columns.find((item)=>item.key===target.dataset.key); if(!column||column.key==="serial")return;
      const used=this.model.columnUsage(column.key), files=column.type==="files"?this.model.boardFileCount(this.model.board,{columnKey:column.key}):0;
      // Files are deleted on the server for good: always ask, and say so (Undo can't restore them).
      if(files){this.view.showConfirm(`Delete "${column.label}"?`,`This column holds ${files} file${files===1?"":"s"}. Deleting it permanently deletes ${files===1?"it":"them"} for everyone — Undo can't bring files back.`,"confirm-delete-column",column.key,"Delete column and files");return;}
      // Connect on: a Connect column's links are removed with it (in the background when there are many): said, no count of links.
      const links=column.type==="connect"&&this.model.relationsAvailable&&used?" Its links are removed too; Undo can't restore them, and links are being cleaned up in the background.":"";
      if(!used){this.runBusy(target,()=>this.model.deleteColumn(column.key),()=>{this.view.closeOverlay();this.update();this.view.toast(`${column.label} column deleted`,true);});}
      else this.view.showConfirm(`Delete "${column.label}"?`,`This column contains data in ${used} record${used===1?"":"s"}. Deleting it will remove those values.${links}`,"confirm-delete-column",column.key,"Delete column");
    }
    if (action === "confirm-delete-column") { const key=target.dataset.payload; this.runBusy(target,()=>this.model.deleteColumn(key),()=>{this.view.closeOverlay();this.update();this.view.toast("Column deleted",true);}); }
    // ---- Table interaction (Stage 4)
    if (action === "cell-open") { this.openCell(target); return; }
    if (action === "conflict-keep-mine") { const c=this.conflict; this.conflict=null; this.conflictState=false; this.view.closeOverlay(); if(c){this.model.updateCell(c.id,c.field,c.mine);this.patchCell(c.id,c.field,true);this.view.toast("Your value was saved");} this.saveFeedback(); return; }
    if (action === "close-overlay" && this.conflict) { this.conflict=null; this.conflictState=false; this.saveFeedback(); }
    if (action === "toggle-cell-option") {
      const id=this.model.idOf(target.dataset.id), field=target.dataset.field, row=this.model.rows.find((r)=>r.id===id), column=this.model.board.columns.find((c)=>c.key===field); if(!row||!column)return;
      const list=this.model.valueList(row[field]), value=target.dataset.value, next=list.includes(value)?list.filter((v)=>v!==value):[...list,value];
      const query=this.root.querySelector('[data-action="cell-option-search"]')?.value||"";
      this.model.updateCell(id,field,next); this.patchCell(id,field,false);
      this.view.showCellOptions(this.model,this.model.rows.find((r)=>r.id===id),column,{query}); this.markPanel(`cell-${id}-${field}`);
      const reopened=this.root.querySelector(".cell-options-popover"); if(reopened)reopened.style.animation="none"; // same picker, updated: no pop-in
      this.root.querySelector(`.cell-option[data-value="${CSS.escape(value)}"]`)?.focus({preventScroll:true});
      return;
    }
    if (action === "set-cell-option") { const id=this.model.idOf(target.dataset.id), field=target.dataset.field, column=this.model.board.columns.find((c)=>c.key===field); this.model.updateCell(id,field,target.dataset.value); this.view.closeOverlay(); if(column?.type==="group"&&this.model.grouped)this.refreshBoard(); else this.patchCell(id,field,true); return; }
    if (action === "inline-add") { this.startInlineAdd(target); return; }
    if (action === "sort-column") { this.applySort(target.dataset.key,target.dataset.direction); return; }
    if (action === "clear-sort") { this.applySort("","desc"); return; }
    if (action === "filter-column") { if(this.model.mirrorQueryOff?.(this.model.board.columns.find((c)=>c.key===target.dataset.key))){this.view.toast("Mirror columns can't be filtered");return;} this.view.showColumnFilter(this.model,target.dataset.key); return; }
    if (action === "clear-column-filter") { const key=target.dataset.key||this.model.columnFilter?.key; if(this.model.columnFilter?.key===key)this.model.columnFilter=null; else if(key)this.model.setColumnRule(key,null); this.view.closeOverlay(); this.update(); return; }
    if (action === "move-column-menu") { const moved=this.model.moveColumn(target.dataset.key,target.dataset.direction); this.view.closeOverlay(); this.update(); if(moved){this.view.toast("Column moved",true);this.root.querySelector(`[data-action="column-menu"][data-key="${CSS.escape(target.dataset.key)}"]`)?.focus();} return; }
    if (action === "show-column" || action === "show-all-columns") { const keys=action==="show-column"?[target.dataset.key]:this.model.board.columns.filter((c)=>!this.model.columnShown(c)).map((c)=>c.key); if(this.model.activeView)keys.forEach((key)=>this.model.setColumnVisible(key,true)); else this.model.updateColumnConfig(Object.fromEntries(keys.map((key)=>[key,{visible:true}]))); this.update(); this.view.showColumnManager(this.model); this.markPanel("columns"); this.view.toast(keys.length===1?"Column shown":`${keys.length} columns shown`,true); return; }
    if (action === "column-menu") this.togglePanel(`column-menu-${target.dataset.key}`,()=>this.view.showColumnMenu(this.model,target.dataset.key));
    if (action === "choose-column-type") { this.view.showColumnNameStep(this.model,target.dataset.type); this.selectOverlayInput('[name="label"]'); }
    if (action === "rename-column") { this.view.showRenameColumn(this.model,target.dataset.key); this.selectOverlayInput('[name="label"]'); }
    if (action === "choose-new-type") this.changeColumnType(target.dataset.key,target.dataset.type,false,target);
    if (action === "confirm-change-type") { const [key,type]=target.dataset.payload.split("|"); this.changeColumnType(key,type,true,target); }
    if (action === "edit-column-options") { if(this.view.columnSettings){this.view.showColumnSettings(this.model,target.dataset.key,{section:"labels"});this.markPanel(`column-${target.dataset.key}`);requestAnimationFrame(()=>this.root.querySelector("#overlay-root .option-editor .option-name")?.focus());} else this.view.showOptionEditor(this.model,target.dataset.key); }
    if (action === "add-option-row") { const list=target.closest("form").querySelector(".option-list"); list.insertAdjacentHTML("beforeend",this.view.optionRow()); list.lastElementChild.querySelector("input").focus(); }
    if (action === "remove-option-row") { const row=target.closest(".option-row"), next=row.nextElementSibling||row.previousElementSibling; row.remove(); (next?.querySelector("input")||this.root.querySelector('[data-action="add-option-row"]'))?.focus(); }
    if (action === "confirm-column-options") this.applyColumnOptions(true,target);
    if (action === "hide-column") { const column=this.model.board.columns.find((item)=>item.key===target.dataset.key); if(column&&this.model.setColumnVisible(column.key,false)){this.view.closeOverlay();this.update();this.view.toast(`${column.label} hidden · show it again from Columns`,true);} }
    if (action === "add-group-column") { const column=this.model.addColumn({label:this.model.uniqueColumnLabel("Group"),type:"group"}); if(column){this.model.grouped=true;this.view.closeOverlay();this.update();this.view.toast("Group column added",true);} }
    if (action === "saved-views") this.togglePanel("views",()=>this.view.showSavedViews(this.model));
    if (action === "set-view") { this.model.setView(target.dataset.view); this.model.showArchived=false; this.update(); }
    if (action === "density-menu") this.togglePanel("density",()=>this.view.showDensityMenu(this.model));
    if (action === "set-density") { this.model.updateSetting("density",target.dataset.value); this.view.closeOverlay(); this.update(); }
    if (action === "view-overflow") this.togglePanel("view-overflow",()=>this.view.showViewOverflow(this.model));
    if (action === "apply-saved-view") { this.model.applyView(target.dataset.id); this.view.closeOverlay(); this.update(); }
    if (action === "delete-saved-view") { this.model.deleteView(target.dataset.id); this.view.showSavedViews(this.model); }
    if (action === "bulk-status") this.view.showQuickChoice("Set selected status",this.model.statusColumn.options.length?this.model.statusColumn.options:["Review","Defective","Clear"],"apply-bulk-status","");
    if (action === "apply-bulk-status") { this.model.bulkUpdate([...this.model.selected],this.model.statusColumn.key,target.dataset.value); this.model.selected.clear(); this.view.closeOverlay(); this.update(); this.view.toast("Selected records updated"); }
    if (action === "bulk-owner") this.view.showQuickChoice("Assign selected records",[...new Set([this.model.profile.initials,...this.model.members.map(m=>m.name),"Unassigned"])],"apply-bulk-owner","");
    if (action === "apply-bulk-owner") { this.model.bulkUpdate([...this.model.selected],this.model.ownerColumn.key,target.dataset.value); this.model.selected.clear(); this.view.closeOverlay(); this.update(); this.view.toast("Owners updated"); }
    if (action === "bulk-priority") this.view.showQuickChoice("Set selected priority",["Low","Medium","High","Critical"],"apply-bulk-priority","");
    if (action === "apply-bulk-priority") { this.model.bulkUpdate([...this.model.selected],this.model.priorityColumn.key,target.dataset.value); this.model.selected.clear(); this.view.closeOverlay(); this.update(); this.view.toast("Priorities updated"); }
    if (action === "settings") this.togglePanel("settings",()=>this.view.showSettings(this.model));
    if (action === "developer" || (action === "settings-section" && target.dataset.section === "api-tokens")) { if (this.apiTokens?.developerVisible()) this.apiTokens.open(target.dataset.section === "api-tokens" ? "tokens" : target.dataset.section || this.apiTokens.homeTab()); return; }
    if (action === "settings-section") { this.model.updateSetting("settingsSection",target.dataset.section); this.view.showSettings(this.model,target.dataset.section); this.markPanel("settings"); }
    if (action === "workspace-manage") this.view.showSettings(this.model,"workspace");
    if (action === "request-delete-workspace") { const workspace=this.model.workspaces.find((w)=>String(w.id)===String(target.dataset.id)), files=workspace?.boards?.some((x)=>x.columns?.some((c)=>c.type==="files")); this.view.showConfirm("Delete workspace?",`All boards and records in this workspace will be deleted${this.model.filesAvailable()?"":" from this browser"}.${files?" Files in Files columns are deleted permanently.":""}`,"confirm-delete-workspace",target.dataset.id); }
    if (action === "confirm-delete-workspace") { const id=target.dataset.payload; this.runBusy(target,()=>this.model.deleteWorkspace(id),()=>{this.view.closeOverlay();this.update();this.view.toast("Workspace deleted",true);}); }
    if (action === "remove-member") { const id=target.dataset.id; this.runBusy(target,()=>this.model.removeMember(id),()=>{this.update();this.view.showSettings(this.model,"members");}); }
    if (action === "theme") { this.model.updateSetting("theme",target.dataset.theme); this.model.updateSetting("palette","default"); this.appearance?.save(); this.view.applyDisplay(this.model); this.view.showSettings(this.model); this.markPanel("settings"); }
    if (action === "invite") this.view.showInvite();
    if (action === "profile-menu") this.togglePanel("profile",()=>this.view.showProfileMenu(this.model,this.auth));
    // PE-3: a manual Lock or Sign out asks first when it would discard pending work, or leave a retry running (pendingWarning).
    if (action === "lock-session" && target.dataset.payload !== "anyway") { const w=this.pendingWarning("lock"); if(w){ this.view.showConfirm(w.title,w.text,"lock-session","anyway","Lock anyway",w.extras); return; } }
    if (action === "lock-session") { this.command?.reset(); this.clearModuleReturn(); this.noteLockSaving(); this.auth.lock(); this.update(); }
    if (action === "request-logout") { const w=this.pendingWarning("sign out"); this.view.showConfirm("Sign out of Jarc?",(w?w.text+" ":"")+(this.entra?"The copies of boards saved in this browser for faster opening are deleted when you sign out.":"Your local board data will remain on this browser."),"confirm-logout","",w?"Sign out anyway":"Confirm",w?w.extras:null); }
    if (action === "retry-board-refresh") { const id=this.model.board?.id; if(id)this.revalidateBoard(id,{copy:true}); this.update(); return; }
    if (action === "confirm-logout") { this.command?.reset(); this.clearModuleReturn(); this.auth.logout(); this.update(); }
    if (action === "profile-settings") this.view.showProfileSettings(this.model);
    if (action === "choose-avatar") document.querySelector("#avatar-file").click();
    if (action === "remove-avatar") { this.model.setAvatar(""); this.view.showProfileSettings(this.model); }
    if (action === "notifications") { const feed=Boolean(this.model.storage.adapter.loadActivityFeed); this.feedFilter="all"; if(this.togglePanel("notifications",()=>this.view.showNotifications(this.model,"all",{loading:feed&&!this.model.feed}))&&feed)this.loadFeed(); }
    if (action === "notification-filter") { this.feedFilter=target.dataset.filter; this.view.showNotifications(this.model,target.dataset.filter); this.markPanel("notifications"); }
    if (action === "mark-notifications") { if(this.model.feed)this.model.markFeedRead(); else this.model.markAllNotificationsRead(); this.view.showNotifications(this.model,this.feedFilter||"all"); this.markPanel("notifications"); const b=this.root.querySelector(".notification-button b"); if(b&&!this.model.unreadCount)b.remove(); }
    if (action === "clear-notifications") this.view.showConfirm("Clear notifications?","This removes every notification from your local inbox.","confirm-clear-notifications");
    if (action === "confirm-clear-notifications") { this.model.clearNotifications(); this.view.closeOverlay(); this.update(); }
    if (action === "open-notification" && this.model.feed) { const board=target.dataset.board, workspace=target.dataset.workspace; this.view.closeOverlay(); if(board&&this.model.workspaces.some((w)=>w.id===workspace&&w.boards.some((b)=>b.id===board)))this.model.openBoard(board,workspace); else if(workspace&&this.model.workspaces.some((w)=>w.id===workspace))this.model.switchWorkspace(workspace); else this.view.toast("That item no longer exists."); this.update(); return; }
    if (action === "open-notification") { const item=this.model.notifications.find((note)=>note.boardId===target.dataset.board && note.workspaceId===target.dataset.workspace && !note.read); if(item)item.read=true; this.model.save({op:"updateUserState"}); this.model.openBoard(target.dataset.board,target.dataset.workspace); this.view.closeOverlay(); this.update(); }
    if (action === "command-palette") this.view.showCommandPalette(this.model);
    if (action === "palette-workspace") { this.view.closeOverlay(); if(!this.model.workspaces.some((w)=>w.id===target.dataset.id&&!w.archived)){this.view.toast("That workspace is no longer available.");return;} this.model.switchWorkspace(target.dataset.id); this.update(); }
    if (action === "palette-board") { this.view.closeOverlay(); try{this.model.openBoard(target.dataset.id,target.dataset.workspace);}catch{this.view.toast("That board is no longer available.");return;} this.update(); }
    if (action === "palette-record") { this.openSearchResult(target.dataset.board,target.dataset.workspace,target.dataset.id,target.dataset.title,{tab:target.dataset.tab||"fields",commentId:target.dataset.comment||""}); return; }
    // Home's "Assigned to me" and My work's table: not search. They open the record's side editor, as in production (openRecordFromList).
    if (action === "open-record-editor") { this.locateToken=(this.locateToken||0)+1;this.locateAbort?.abort?.();this.locating=null;this.searchTarget=null; /* cancel a Search JARC locate still waiting */ this.openRecordFromList(target.dataset.board,target.dataset.workspace,target.dataset.id,target.dataset.title,{tab:target.dataset.tab||"fields",commentId:target.dataset.comment||""}); return; }
    if (action === "reveal-clear") { this.model.clearReveal(); this.searchTarget = null; this.update(); return; }
    if (action === "search-retry") { this.command?.retry(); return; }
    if (action === "run-command") this.runCommand(target.dataset.command);
    if (action === "global-search") this.view.showGlobalSearch();
    if(action==="move-board"){const choices=this.model.workspaces.filter(w=>w.id!==this.model.currentWorkspaceId&&!w.archived);this.view.overlay(`<div class="modal small-modal"><div class="modal-head"><h2>Move board to workspace</h2>${this.view.closeButton()}</div><div class="choice-list">${choices.map(w=>`<button data-action="apply-move-board" data-id="${this.view.attr(target.dataset.id)}" data-workspace="${this.view.attr(w.id)}">${this.view.escape(w.name)}</button>`).join("")||"<p>Create another workspace to move this board.</p>"}</div></div>`);}
    if (action === "apply-move-board") { const ws=this.model.workspaces.find(w=>w.id===target.dataset.workspace); if(ws){this.model.moveBoardToWorkspace(target.dataset.id,ws.id);this.view.closeOverlay();this.update();this.view.toast("Board moved");} }
    if (action === "archive-board") { this.model.archiveBoard(target.dataset.id,!this.model.workspace.boards.find(b=>b.id===target.dataset.id)?.archived); this.view.closeOverlay();this.update();this.view.toast("Board archive updated"); }
    if(action==="shortcuts")this.view.showShortcuts();
    if (action === "import") this.view.showImport(this.model);
    if (action === "choose-import-file") document.querySelector("#import-file").click();
    if (action === "export") { if(this.model.serverView&&!this.model.serverViewComplete)this.exportWholeView(); else if(!this.model.serverView&&this.model.boardLoadState().state!=="full")this.view.toast("This board is still loading, so nothing was exported. Try again in a moment."); else this.exportCsv(); }
    if (action === "export-backup") this.exportBackup();
    // An outside click doesn't close a dialog that asks to stay open (data-keep-open: e.g. a Manage access change in flight), as Escape doesn't.
    if (action === "close-overlay" && (event.target === target || target.closest("button")) && !(event.target === target && target.querySelector?.("[data-keep-open]"))) this.view.closeOverlay();
  }

  onInput(event) {
    if (event.target.matches?.('.view-filter-rule input[type="date"]')) this.syncDateRow(event.target);
    if (this.appearance?.onInput(event.target)) return;
    if (event.target.closest?.(".form-wizard")) { this.forms?.onInput?.(event.target); return; }
    if (event.target.dataset?.action === "comment-input") { this.comments?.onInput(event.target); return; }
    if (event.target.dataset?.action === "qf-search") { this.quickFilters?.onInput(event.target); return; }
    if (event.target.dataset?.action === "acct-search") { this.accounts?.onSearch(event.target); return; }
    if (event.target.dataset?.action?.startsWith("apitok-")) { this.apiTokens?.onInput(event.target); return; }
    if (this.employees && this.peopleAction(event.target.dataset?.action, event.target)) { this.employees.onInput(event.target, event); return; }
    if (event.target.dataset?.action?.startsWith("fabric-")) { this.fabric?.onInput(event.target, event); return; }
    if (event.target.dataset.action === "files-filter") { const term=event.target.value.trim().toLowerCase(), panel=event.target.closest(".files-popover"); let shown=0; panel?.querySelectorAll(".file-list > li:not([data-upload])").forEach((li)=>{const hit=!term||li.textContent.toLowerCase().includes(term);li.hidden=!hit;if(hit)shown+=1;}); const empty=panel?.querySelector(".file-filter-empty"); if(empty)empty.hidden=shown>0; return; }
    if (event.target.dataset.action === "cell-option-search") { this.view.filterOptions(event.target.closest(".cell-options-popover"),event.target.value); return; }
    if (event.target.dataset.action === "workspace-search") { const term=event.target.value.toLowerCase(); document.querySelectorAll(".workspace-list > button").forEach((button)=>{button.hidden=!button.textContent.toLowerCase().includes(term);}); return; }
    if (event.target.dataset.action === "column-picker-search") { this.view.showColumnPicker(this.model,event.target.value); return; }
    if (event.target.dataset.action === "command-search") { this.command?.onInput(event.target.value); return; }
    if (event.target.dataset.action === "connect-search") { clearTimeout(this.connectSearchTimer); const text=event.target.value; this.connectSearchTimer=setTimeout(()=>this.searchConnect(text),200); return; }
    if (event.target.dataset.action === "column-type-search" && event.target.closest(".column-picker")) { this.view.columnPicker?.filter(event.target.value); return; }
    if (event.target.dataset.action === "column-type-search") {
      const term=event.target.value.trim().toLowerCase(), modal=event.target.closest(".column-chooser"), options=[...modal.querySelectorAll(".chooser-option")];
      options.forEach((b)=>{b.hidden=Boolean(term)&&!b.dataset.search.includes(term);});
      modal.querySelectorAll(".chooser-group").forEach((g)=>{g.hidden=![...g.querySelectorAll(".chooser-option")].some((b)=>!b.hidden);});
      modal.querySelector(".chooser-empty").hidden=options.some((b)=>!b.hidden); return;
    }
    if (event.target.dataset.action !== "search") return;
    // A fully loaded board is drawn once typing pauses (each drawing rebuilds the whole board): the box itself is never
    // redrawn while typing, so it stays responsive. The query is stored at once, so any drawing in between uses it.
    // A partly loaded board searches on the server, which already waits for a pause (BoardModel.syncServerQuery): it is
    // drawn at once as before, so its rows and its record count always change together.
    this.model.query=event.target.value;
    clearTimeout(this.searchTimer);
    if(this.model.board&&this.model.boardLoadState?.(this.model.board.id)?.state==="partial"){
      this.searchTimer=null; const cursor=event.target.selectionStart; this.update();
      const input=document.querySelector('[data-action="search"]'); input?.focus(); input?.setSelectionRange(cursor,cursor); return;
    }
    this.searchTimer=setTimeout(()=>{
      this.searchTimer=null;
      const before=document.querySelector('[data-action="search"]'), typing=before&&document.activeElement===before, cursor=typing?before.selectionStart:null;
      this.update();
      if(!typing)return;
      const input=document.querySelector('[data-action="search"]'); input?.focus(); input?.setSelectionRange(cursor,cursor);
    },AppController.SEARCH_PAUSE_MS);
  }
  static SEARCH_PAUSE_MS = 150;
  // Select all and export act on the whole view, so a view with records still on the server loads them first. Past the limit
  // nothing is selected, and the person is told in a message that stays until it's closed.
  async withWholeView(fn){
    const view=this.model.serverView, loading=view&&!this.model.serverViewComplete, limit=BoardModel.SELECT_ALL_LIMIT;
    const tooMany=()=>{this.update();this.view.showMessage("Nothing was selected",`This view has ${(view.total||0).toLocaleString()} records, and Select all works on up to ${limit.toLocaleString()} at a time. Narrow the search or filters first. To download every record in this view, use Export, which has no such limit.`);};
    if(view&&view.total>limit){tooMany();return;}
    if(loading){
      this.view.toast(`Loading all ${(view.total||0).toLocaleString()} records…`);
      try{
        let done="changed"; for(let i=0;i<3&&done==="changed";i+=1)done=await this.model.completeServerView();
        if(done===false){tooMany();return;}
        if(done!==true){this.view.toast("The board changed while loading, so nothing was done. Try again.");this.update();return;}
      }
      catch{this.view.toast("Not all the records arrived, so nothing was done.");this.update();return;}
    }
    fn();
    if(loading)this.update();
  }
  // Virtual rows: as the table scrolls, each group shows only the rows near the viewport and asks for its next page when
  // its end comes near. Only a group whose range changed is rebuilt; nothing runs while someone is typing in a row. Every group is
  // measured before any is rebuilt: measuring after a rebuild makes the browser lay out the whole table again, once per group.
  scheduleVirtual(){ if(this.virtualFrame)return; this.virtualFrame=requestAnimationFrame(()=>{this.virtualFrame=null;this.syncVirtual();}); }
  syncVirtual(){
    const view=this.view, wrap=this.root.querySelector(".board-view-region .table-wrap");
    if(!wrap||!view.virtual)return;
    const sample=wrap.querySelector("tr[data-record-context]"); if(sample?.offsetHeight)view.rowHeight=sample.offsetHeight;
    // The rows' pitch: their height plus the table's row gap (border-spacing), from two neighbouring rows. Spacers and the
    // window use it, so they match a fully drawn table at any density.
    const next=sample?.nextElementSibling, measured=view.rowPitch; if(next?.matches("tr[data-record-context]")){const pitch=next.offsetTop-sample.offsetTop;if(pitch>=sample.offsetHeight&&pitch<sample.offsetHeight*2){view.rowPitch=pitch;view.rowGap=pitch-sample.offsetHeight;}}
    // Spacers drawn before the pitch was known (the first drawing) or at another density are corrected in place.
    if(view.rowPitch&&view.rowPitch!==measured)for(const s of wrap.querySelectorAll("tr.row-spacer[data-rows]")){const td=s.firstElementChild;if(td)td.style.height=`${view.spacerHeight(Number(s.dataset.rows))}px`;if(s.classList.contains("row-reserved")&&td)td.style.backgroundSize=`100% ${view.rowPitch}px`;}
    const h=view.rowPitch||view.rowHeight||AppView.ROW_HEIGHT, box=wrap.getBoundingClientRect(), BUFFER=15;
    view.rowRanges||=new Map();
    const rebuild=[];
    // A search applied here that shows nothing yet (BoardGroups, searchEmpty) reserves no rows, so every group is near: one page
    // at a time for the whole board, group by group, instead of all groups at once.
    let paced=view.searchEmpty&&this.model.serverPageLoading;
    for(const body of wrap.querySelectorAll("tbody[data-window-key]")){
      const key=body.dataset.windowKey, info=view.virtual.get(key); if(!info)continue;
      const top=body.getBoundingClientRect().top+(body.rows[0]?.offsetHeight||0), near=top+info.count*h<box.bottom+800&&top<box.bottom+800;
      if(near&&this.model.groupHasMore(info.name)&&!paced){paced=Boolean(view.searchEmpty);this.model.loadServerPage(info.name,{limit:(box.top-top)/h-info.count>100?200:100});} // far behind: bigger pages
      const from=Math.max(0,Math.floor((box.top-top)/h)), to=Math.min(info.count,Math.ceil((box.bottom-top)/h));
      const visible=to>0&&from<info.count;
      if(!visible&&info.end===info.start)continue;
      if(visible&&from>=info.start&&to<=info.end)continue;
      if(!visible&&!(info.start<info.count))continue;
      if(body.contains(document.activeElement)&&document.activeElement.matches("input,textarea,select"))continue;
      view.rowRanges.set(key,visible?[Math.max(0,from-BUFFER),Math.min(info.count,to+BUFFER)]:[0,0]);
      rebuild.push({body,name:info.name,range:view.rowRanges.get(key)});
    }
    if(!rebuild.length)return;
    const all=this.model.displayRows; // what is drawn: the view's rows plus a record revealed from search
    for(const {body,name,range} of rebuild){const rows=all.filter((r)=>this.model.groupOf(r)===name);if(!view.moveGroupWindow(body,this.model,name,rows,range))this.rebuildGroup(body,name,rows);}
  }
  // Redraws one group's rows. A cell or button that had keyboard focus in it gets it back (without scrolling), so moving
  // through a long board with the keyboard never drops focus when the rows around it are redrawn.
  rebuildGroup(body,name,rows){
    const active=document.activeElement, keep=body.contains(active)&&active.dataset?.id?{id:active.dataset.id,field:active.dataset.field||"",action:active.dataset.action||""}:null;
    body.outerHTML=this.view.groupSection(this.model,name,rows,{editable:!this.model.board.source?.readOnly,loose:!this.model.board.groups.includes(name),large:true});
    if(this.searchTarget)this.reapplySearchTarget();
    if(!keep)return;
    const group=[...this.root.querySelectorAll("tbody.board-group")].find((b)=>b.dataset.group===name);
    [...(group?.querySelectorAll(`[data-id="${CSS.escape(keep.id)}"]`)||[])].find((el)=>(el.dataset.field||"")===keep.field&&(el.dataset.action||"")===keep.action)?.focus({preventScroll:true});
  }
  // After a print the board is drawn near the viewport again. afterprint does that when the print or its cancellation
  // ends; if a browser never sends it, print mode ending (matchMedia) or the person's next pointer, key, wheel or focus
  // does, so a long board never stays drawn in full.
  endPrintAll(){if(this.view.printAll){this.view.printAll=false;this.update();}}
  watchPrintEnd(){
    const events=["pointerdown","keydown","wheel","focus"], media=window.matchMedia?.("print");
    const stop=()=>{for(const t of events)window.removeEventListener(t,stop,true);media?.removeEventListener?.("change",onMedia);this.endPrintAll();};
    const onMedia=(e)=>{if(!e.matches)stop();};
    media?.addEventListener?.("change",onMedia);
    setTimeout(()=>{for(const t of events)window.addEventListener(t,stop,true);},0);
  }
  // Some of the board's records aren't in the page: rows drawn only near the viewport, or records not loaded yet.
  rowsOffPage(){const v=this.view.virtual;return Boolean(v&&[...v.values()].some((i)=>i.end-i.start<i.count))||Boolean(this.model.serverView);}
  // Puts keyboard focus on a record's control (e.g. its drag handle) after a redraw. On a long board the record may be
  // outside the rows that are drawn: its group's window is moved to it first, then it is focused and scrolled into view.
  focusRecordControl(id,selector){
    const find=()=>this.root.querySelector(`${selector}[data-id="${CSS.escape(String(id))}"]`);
    let el=find();
    if(!el&&this.view.virtual){
      const drawn=this.model.displayRows, row=drawn.find((r)=>r.id===id), name=row&&this.model.groupOf(row), info=name!==undefined&&this.view.virtual.get(`group:${name}`);
      const body=info&&[...this.root.querySelectorAll("tbody[data-window-key]")].find((b)=>b.dataset.group===name);
      if(body){const rows=drawn.filter((r)=>this.model.groupOf(r)===name),i=rows.findIndex((r)=>r.id===id);if(i>=0){(this.view.rowRanges||=new Map()).set(`group:${name}`,[Math.max(0,i-15),Math.min(rows.length,i+16)]);this.rebuildGroup(body,name,rows);el=find();}}
    }
    if(!el)return false;
    el.focus({preventScroll:true}); el.scrollIntoView({block:"nearest",inline:"nearest"}); this.scheduleVirtual();
    return true;
  }
  // A page of a group arrived while scrolling: only that group changes. → false when the whole screen has to be drawn instead.
  showGroupPages(names){
    const view=this.view, wrap=this.root.querySelector(".board-view-region .table-wrap");
    // A table that showed no rows has its header's Select all switched off, so it's drawn in full.
    if(!wrap||wrap.classList.contains("is-empty")||!view.virtual||this.model.currentView!=="table")return false;
    if(document.querySelector(".view-filter-form")||document.querySelector("#overlay-root")?.children.length)return false;
    const bodies=names.map((name)=>[...wrap.querySelectorAll("tbody[data-window-key]")].find((b)=>b.dataset.group===name));
    if(bodies.some((b)=>!b||(b.contains(document.activeElement)&&document.activeElement.matches("input,textarea,select"))))return false;
    const all=this.model.displayRows;
    names.forEach((name,i)=>{const key=`group:${name}`,info=view.virtual.get(key);if(!info)return;(view.rowRanges||=new Map());if(!view.rowRanges.has(key))view.rowRanges.set(key,[info.start,info.end]);this.rebuildGroup(bodies[i],name,all.filter((r)=>this.model.groupOf(r)===name));});
    const selectAll=wrap.querySelector("input[data-action=select-all]");
    if(selectAll){const rows=this.model.visibleRows;selectAll.checked=rows.length>0&&rows.every((r)=>this.model.selected.has(r.id));} // select-all covers the view's rows only
    this.scheduleVirtual();
    return true;
  }
  // Server results and pages: shown even while the search box has focus, keeping the caret where it was.
  renderServerView(groups=null){
    if(!this.ready||!this.auth.authenticated||this.model.screen!=="board")return;
    if(groups&&this.showGroupPages(groups))return;
    const input=document.querySelector('[data-action="search"]');
    if(input&&document.activeElement===input&&!document.querySelector("#overlay-root")?.children.length){const at=input.selectionStart;this.update();const next=document.querySelector('[data-action="search"]');next?.focus();next?.setSelectionRange(at,at);return;}
    this.refreshWhenIdle();
  }
  // The editor's conditions as a filter, read from the form (groups nested as drawn). Every row stays in the draft whatever its
  // values; finishFilterDraft (Apply / Save) leaves out a list condition with nothing chosen, as it does an empty text.
  readFilterDraft(){
    const form=document.querySelector(".view-filter-form"); if(!form)return;
    const noValue=this.view.constructor.FILTER_NO_VALUE;
    const ruleOf=(row)=>{
      const q=(n)=>row.querySelector(`[name="${n}"]`),key=q("key").value,cmp=q("cmp").value;
      if(noValue.has(cmp))return {key,cmp};
      if(cmp==="datePreset"){const preset=q("preset")?.value||"today";return {key,cmp,values:preset==="pastDays"||preset==="nextDays"?[preset,String(q("days")?.value||"7").trim()]:[preset]};}
      if(q("from")||q("to"))return {key,cmp,values:[String(q("from")?.value??"").trim(),String(q("to")?.value??"").trim()]};
      // The value list (FilterValuePicker): text typed and not chosen is committed first (never dropped), then the chosen values
      // exactly as stored (spaces kept), [] when none is chosen.
      // Text that can't be committed (not a choice / person) stays in the draft as `pending`, drawn back into the box on a redraw;
      // checkFilterRows stops Apply on it, and finishFilterDraft never sends it.
      const json=q("values-json"); if(json){const p=row.querySelector(".fvp")?.fvp,typed=p?.commitTyped?.();let list=[];try{list=JSON.parse(json.value);}catch{list=[];}const values=Array.isArray(list)?list.filter((x)=>typeof x==="string"):[];return typed&&!typed.ok?{key,cmp,values,pending:p.text()}:{key,cmp,values};}
      const one=q("value");
      // An empty date box on "is" / "is not" is nothing chosen (left out on Apply), never "is (empty)" by accident.
      if(one&&one.type==="date"&&!one.value&&["in","notIn"].includes(cmp))return {key,cmp,values:[]};
      if(one)return {key,cmp,values:[String(one.value).trim()]};
      return {key,cmp,values:[""]};
    };
    const nodeOf=(el)=>{
      const groups=[...el.querySelector(":scope > .view-filter-groups").children].filter((g)=>g.classList.contains("view-filter-node")).map(nodeOf);
      return {op:el.querySelector(":scope > .field [name='op'], :scope > .view-filter-group-head [name='op']")?.value==="or"?"or":"and",rules:[...el.querySelector(":scope > .view-filter-rules").querySelectorAll(":scope > .view-filter-rule")].map(ruleOf),...(groups.length?{groups}:{})};
    };
    const root=form.querySelector(".view-filter-node"); if(root)this.filterDraft=nodeOf(root);
  }
  // Before Apply / Save: every value typed but not yet applied must be one the condition can use. Typed list text is committed
  // (exact text, or the one choice / person it names); a person, label, number or date that can't be used marks its row with
  // the reason, focuses it and stops Apply (the panel stays open with what was typed). → true when everything can be applied.
  checkFilterRows(){
    const form=document.querySelector(".view-filter-form"); if(!form)return true;
    let first=null;
    for(const row of form.querySelectorAll(".view-filter-rule")){const at=this.checkFilterRow(row,{commit:true});if(at&&!first)first=at;}
    // The first refused value gets the focus WITHOUT opening its suggestion list, so the row's reason stays in view.
    if(first){const p=first.closest?.(".fvp")?.fvp;if(p)p.focusQuietly();else first.focus();return false;}
    return true;
  }
  // A date box's row, one message at a time: empty → the removal hint only ("is" / "is not"); typed but incomplete or not a
  // date (the browser then reports "" with badInput) → the date error only; a valid date → neither.
  syncDateRow(input){
    const row=input.closest?.(".view-filter-rule");if(!row)return;
    const bad=Boolean(input.validity?.badInput),hint=input.parentElement?.querySelector(".date-removal");
    if(hint)hint.hidden=Boolean(input.value)||bad;
    this.checkFilterRow(row);
  }
  // One row's check (Apply, and again as a marked number / date is corrected, so a fixed value loses its message at once).
  // → the element to focus when something can't be used, else null.
  checkFilterRow(row,{commit=false}={}){
    let bad="",at=null;
    const p=row.querySelector(".fvp")?.fvp;
    if(p&&commit){const r=p.commitTyped();p.showError(r.ok?"":r.error);if(!r.ok){bad=r.error;at=p.input;}}
    for(const input of row.querySelectorAll('input[type="number"],input[type="date"]')){
      const wrong=input.validity?.badInput||(input.type==="number"&&input.value!==""&&!Number.isFinite(Number(input.value)));
      input.toggleAttribute("aria-invalid",Boolean(wrong));
      if(wrong&&input.type==="date"){const h=input.parentElement?.querySelector(".date-removal");if(h)h.hidden=true;} // the error, not also the hint
      if(wrong&&!bad){bad=input.type==="number"?"Enter a number here (digits, an optional decimal point and minus sign).":"Enter a complete date here, or clear it.";at=input;}
      if(wrong&&!input.dataset.recheck){input.dataset.recheck="1";const again=()=>this.checkFilterRow(row);input.addEventListener("input",again);input.addEventListener("change",again);}
    }
    let note=row.querySelector(":scope > .view-filter-row-error");
    if(!p){if(bad&&!note){note=document.createElement("p");note.className="view-filter-row-error field-error";note.setAttribute("role","alert");row.append(note);}if(note){note.textContent=bad;note.hidden=!bad;}}
    row.classList.toggle("is-invalid",Boolean(bad)||Boolean(p?.root.classList.contains("is-invalid")));
    return at;
  }
  // The draft cleaned for saving: rules without a value dropped (as before), empty groups dropped. Returns { filter } or
  // { error } with the first problem a person can fix (the server checks the same and refuses anything else).
  finishFilterDraft(){
    const noValue=this.view.constructor.FILTER_NO_VALUE,num=(v)=>v!==""&&Number.isFinite(Number(v));let error="";
    const check=(r)=>{
      const v=r.values||[];
      if(noValue.has(r.cmp))return {key:r.key,cmp:r.cmp};
      // "is" / "is not" / "includes": the values chosen (a saved [""] = "(empty)" stays); with nothing chosen (an untouched new
      // condition, or every chip removed) the condition is left out.
      if(["in","notIn","anyToken","noToken"].includes(r.cmp))return v.length?{key:r.key,cmp:r.cmp,values:v}:null;
      if(r.cmp==="datePreset"){if(v.length===2&&!(/^\d{1,4}$/.test(v[1])&&Number(v[1])>=1&&Number(v[1])<=3650))error||="Enter a number of days from 1 to 3650.";return r;}
      if(r.cmp==="between"||r.cmp==="dateRange"){
        if(v[0]===""&&v[1]==="")return null;
        if(r.cmp==="between"?!(num(v[0])&&num(v[1])):!(v[0]&&v[1]))error||=r.cmp==="between"?"Enter both numbers for \"is between\".":"Choose both dates for a date range.";
        return r;
      }
      if(v[0]===undefined||v[0]==="")return null; // nothing typed: no condition (contains "" would match everything)
      if(["eq","ne","gt","lt","gte","lte"].includes(r.cmp)&&!num(v[0]))error||="Enter a number for each number comparison.";
      return {key:r.key,cmp:r.cmp,values:v.filter((x)=>x!=="")};
    };
    const clean=(n)=>{const rules=(n.rules||[]).map(check).filter(Boolean),groups=(n.groups||[]).map(clean).filter(Boolean);return rules.length||groups.length?{op:n.op,rules,...(groups.length?{groups}:{})}:null;};
    const filter=clean(this.filterDraft);
    // T1: the server's limits (25 conditions, 10 groups, 3 levels, 100 values), checked here first.
    error||=BoardModel.filterLimitError(filter);
    return error?{error}:{filter};
  }
  onChange(event) {
    if (event.target.dataset?.action === "comment-input") return;
    if (event.target.dataset?.action?.startsWith("qf-")) return; // T2 Quick filters: handled on click / input
    if (event.target.closest?.(".form-fill")) { this.forms?.onChange(event.target); return; }
    if (event.target.closest?.(".form-designer")) return;
    if (event.target.dataset?.action === "cc-filter") { this.command?.onFilterChange(event.target); return; }
    if (event.target.dataset?.action === "connect-toggle") { this.toggleConnect(event.target); return; }
    // The condition editor: a new column or comparison (or period) needs other inputs, so the row is drawn again.
    if (event.target.closest?.(".view-filter-rule") && ["key","cmp","preset"].includes(event.target.name)) {
      const row=event.target.closest(".view-filter-rule"),path=(row.dataset.path||"r").split(".").slice(1).map(Number),index=Number(row.dataset.index);
      this.readFilterDraft();
      const node=path.reduce((n,i)=>n?.groups?.[i],this.filterDraft),r=node?.rules?.[index];
      // A new column or comparison clears the draft's values (they may not fit it); nothing is applied or saved until Apply / Save.
      const V=this.view.constructor,cleared=(c,cmp)=>cmp==="datePreset"?["today"]:V.filterValueSource(c,cmp)?[]:[""];
      if(r&&event.target.name==="key"){const c=this.model.board.columns.find((x)=>x.key===r.key),cmps=V.filterCmpsFor(c?.type),cmp=cmps.includes(r.cmp)?r.cmp:cmps[0];node.rules[index]={key:r.key,cmp,values:cleared(c,cmp)};}
      if(r&&event.target.name==="cmp")node.rules[index]={key:r.key,cmp:r.cmp,values:cleared(this.model.board.columns.find((x)=>x.key===r.key),r.cmp)};
      this.view.showViewFilter(this.model,this.filterDraft);
      document.querySelector(`.view-filter-rule[data-path="${row.dataset.path}"][data-index="${index}"] [name="${event.target.name}"]`)?.focus();
      return;
    }
    if (event.target.dataset?.action === "integration-wizard-workspace") { this.integrations?.onAction("integration-wizard-workspace", event.target); return; }
    if (event.target.dataset?.action?.startsWith("apitok-")) { this.apiTokens?.onChange(event.target); return; }
    if (this.employees && this.peopleAction(event.target.dataset?.action, event.target)) { this.employees.onChange(event.target); return; }
    if (event.target.dataset?.action?.startsWith("fabric-")) { this.fabric?.onChange(event.target); return; }
    if (event.target.dataset?.action === "acct-filter") { this.accounts?.onFilter(event.target); return; }
    if (event.target.dataset?.action === "acct-ws-role") { this.accounts?.onChange(event.target); return; }
    // Display columns: show/hide one column, or all of them (Item always stays).
    // The Record ID system column: shown or hidden for this person only (it is never part of the board or a view).
    if (event.target.dataset?.action === "record-id-toggle") { this.model.updateSetting("hideRecordId",!event.target.checked); this.refreshViewChrome(); document.querySelector('#overlay-root [data-action="record-id-toggle"]')?.focus(); return; }
    if (event.target.dataset?.action === "column-toggle" || event.target.dataset?.action === "column-toggle-all") {
      const all=event.target.dataset.action==="column-toggle-all";
      const changed=all?this.model.setAllColumnsVisible(event.target.checked):this.model.setColumnVisible(event.target.dataset.key,event.target.checked);
      if(changed!==false)this.refreshViewChrome();
      return;
    }
    if (event.target.dataset?.action === "files-input") { const input=event.target, files=[...input.files]; input.value=""; this.addFiles(input.dataset.id,input.dataset.field,files); return; }
    const action=event.target.dataset.action;
    if(action==="login-theme"){this.model.updateSetting("theme",event.target.value);this.view.applyDisplay(this.model);return;}
    if(action==="home-sort"){this.model.updateSetting("homeSort",event.target.value);this.update();return;}
    if(action==="quick-view"){this.model.setQuickShow(event.target.value);this.model.showArchived=false;this.update();const note=this.model.takeQuickNotice?.();if(note)this.view.toast(note);return;}
    if(action==="import-mapping"){const data=Object.fromEntries(new FormData(event.target.form));this.view.showImportPreview(this.model,this.pendingImport,data);return;}
    if (action === "filter") { this.model.setQuickStatus(event.target.value); this.update(); }
    if (action === "select") return; // handled on click (Shift-click selects a range)
    if (action === "select-all") { const on=event.target.checked; const apply=()=>{this.model.visibleRows.forEach((row)=>on?this.model.selected.add(row.id):this.model.selected.delete(row.id)); this.update();}; if(on)this.withWholeView(apply); else apply(); }
    if (action === "density") { this.model.updateSetting("density",event.target.checked?"compact":"comfortable"); document.documentElement.dataset.density=this.model.settings.density; }
    if (action === "setting") { this.model.updateSetting(event.target.dataset.key,event.target.checked); this.update(); this.view.showSettings(this.model); }
    if (action === "setting-select") { const key=event.target.dataset.key; const value=["density","fontSize"].includes(key)?event.target.value.toLowerCase():event.target.value; this.model.updateSetting(key,value); this.update(); this.view.showSettings(this.model,this.model.settings.settingsSection); }
    if (action === "board-title-inline") { this.model.renameBoard(this.model.currentBoardId,event.target.value); this.update(); this.view.toast("Board name saved"); }
    if (action === "import-file") this.importData(event.target.files[0]);
    if (action === "xl-import-file") { const file = event.target.files[0]; event.target.value = ""; if (file && this.imports?.enabled) this.imports.upload(file); return; }
    if (action === "avatar-file") this.loadAvatar(event.target.files[0]);
  }
  onSubmit(event) {
    event.preventDefault(); const action=event.target.dataset.action; const data=Object.fromEntries(new FormData(event.target));
    if (action === "quick-create-form") { this.submitQuickCreate(event.target); return; }
    if (action === "form-design-form") { if (this.model.features?.nativeForms) this.forms?.saveDesigner(); return; }
    if (action === "form-fill-form") { if (this.model.features?.nativeForms) this.forms?.submitFill(); return; }
    if (action?.startsWith("integration-")) { this.integrations?.onSubmit(action, data, event.target); return; }
    if (action?.startsWith("health-")) { this.health?.onSubmit(action, data, event.target); return; }
    if (action?.startsWith("apitok-")) { this.apiTokens?.onSubmit(action, event.target); return; }
    if (this.employees && this.peopleAction(action, event.target)) { this.employees.onSubmit(action, event.target); return; }
    if (action?.startsWith("fabric-")) { this.fabric?.onSubmit(action, event.target); return; }
    if (action?.startsWith("acct-")) { this.accounts?.onSubmit(action, data, event.target); return; }
    if ((action === "group-form" || action === "group-delete-form") && this.groupActions) { this.groupActions.onSubmit(action, data, event.target); return; }
    if (action === "workspace-form") { this.runBusy(event.submitter,()=>this.model.createWorkspace(data)?undefined:false,()=>{this.view.closeOverlay();this.update();this.view.toast("Workspace created");}); return; }
    if(action==="login-form"){
      data.username=String(data.username||"").trim();
      if(!data.username){const field=event.target.querySelector('[name="username"]');field.value="";field.reportValidity();return;}
      if(!event.target.reportValidity())return;
      this.auth.draftUsername=data.username;this.auth.draftRememberUsername=Boolean(data.rememberUsername);this.auth.draftRememberSession=Boolean(data.rememberSession);
      const signedIn=this.auth.login(data.username,data.password,Boolean(data.rememberSession),Boolean(data.rememberUsername));
      if(signedIn)this.model.syncUsername(data.username);this.update();return;
    }
    // T3: the Sort panel's draft (up to four levels). Applying it changes only this screen's sort (and the open view's unsaved
    // state); before T3 this also set the board's shared manualOrder to false and saved the board, for everyone.
    if(action==="sort-form"){this.applySortDraft(event.target);return;}
    if(action==="confirm-import-form"){let result;this.runBusy(event.submitter,()=>{result=this.model.importRows(this.pendingImport,data);},()=>{this.pendingImport=null;this.view.closeOverlay();this.update();this.view.toast(result.valid.length+" records imported"+(result.issues.length?" · "+result.issues.length+" skipped":""),true);});return;}
    if (action === "record-form" && data.id && event.target.dataset.conflicts && !event.target.dataset.conflictsSeen) { event.target.dataset.conflictsSeen="1"; this.view.formNotice(event.target, event.target.querySelector(".form-live-notice")?.innerHTML.replace("Saving will replace", "Save again to replace")||"A colleague changed this record. Save again to keep your values.","warning"); return; }
    if (action === "record-form") { const edit=Boolean(data.id); const fd=new FormData(event.target); this.model.board.columns.filter((column)=>this.model.isMultiColumn(column)&&event.target.querySelector(`[name="${CSS.escape(column.key)}"]`)).forEach((column)=>{data[column.key]=fd.getAll(column.key);}); this.model.board.columns.filter((column)=>column.type==="checkbox").forEach((column)=>{data[column.key]=Boolean(data[column.key]);});
      // Editing: send only what changed in this form, so fields a colleague updated meanwhile aren't overwritten.
      if(edit&&event.target.dataset.initial){const initial=JSON.parse(event.target.dataset.initial),now=this.view.formValues(event.target);for(const key of Object.keys(initial))if(JSON.stringify(initial[key])===JSON.stringify(now[key]))delete data[key];} this.validationHint=this.typedValidationHint(data); const unsaved=event.target.dataset.unsaved; this.runBusy(event.submitter,()=>{this.model.upsert(data);},()=>{if(unsaved)this.dropUnsaved(unsaved);this.view.closeOverlay();this.update();this.view.toast(edit?"Record updated":"Record added");}); }
    if (action === "board-form") { this.runBusy(event.submitter,()=>{if(data.id){this.model.renameBoard(data.id,data.name);const b=this.model.workspace.boards.find(b=>b.id===data.id);b.description=data.description;this.model.save({op:"updateBoard",boardId:data.id});}else{this.model.currentWorkspaceId=data.workspace;this.model.createBoard(data.name,data.description,data.template);}},()=>{this.view.closeOverlay();this.update();this.view.toast(data.id?"Board renamed":"Board created");}); }
    if (action === "invite-form") { if(this.model.addMember(data)){this.view.closeOverlay();this.update();this.view.toast("Member added");}else this.view.showMessage("Member not added","Use a unique email address."); }
    if (action === "global-search-form") this.globalSearch(data.term);
    if (action === "add-group-form") { if (this.model.addGroup(data.name)) { this.view.showGroupManager(this.model); this.view.toast("Group added"); } else this.view.showMessage("Group not added","Use a unique, non-empty group name."); }
    if (action === "connect-picker-form") { this.saveConnect(); return; }
    if (action === "view-filter-form") {
      if (!this.checkFilterRows()) return; // a value that can't be applied: the row says why, the panel stays open
      this.readFilterDraft();
      const done=this.finishFilterDraft();
      if(done.error){this.view.showViewFilter(this.model,this.filterDraft,{error:done.error});return;}
      // A new filter object: the board's cached conditions and their resolved dates are worked out again (no stale filter).
      this.model.setViewFilter(done.filter); this.view.closeOverlay(); this.update(); return;
    }
    if (action === "column-filter-form") {
      const form=event.target, key=data.key, op=data.op, noValue=["empty","not-empty","checked","unchecked"].includes(op);
      const value=op==="in"?new FormData(form).getAll("value"):String(data.value??"").trim();
      // T1: the column's condition in the board's one filter (saved with a view as part of `filter`).
      let error="";
      if(op==="in"&&!value.length)error=this.model.setColumnRule(key,null);
      else if(!noValue&&value===""){form.querySelector('[name="value"]')?.focus();this.view.toast("Enter a value to filter by");return;}
      else{const rule=BoardModel.ruleFromColumnFilter({key,op,value:noValue?"":value});if(!rule){this.view.toast("This filter can't be used");return;}error=this.model.setColumnRule(key,rule);}
      if(error){this.view.toast(error);return;}
      this.model.selected?.clear?.();this.view.closeOverlay(); this.update(); return;
    }
    if (action === "create-column-form") { let column; this.runBusy(event.submitter,()=>{const [via,source]=String(data.mirrorPair||"").split("|");column=this.model.addColumn({label:data.label,type:data.type,options:data.options||"",multiple:data.multiple==="on",link:data.linkBoard?{boardId:data.linkBoard}:null,mirror:via&&source?{via,column:source,show:data.mirrorShow||"list"}:null});if(column&&data.insertAfter)this.placeNewColumn(column,data.insertAfter);return column?undefined:false;},()=>{this.view.closeOverlay();this.update();this.view.columnPicker?.remember(this.model,data.type);this.root.querySelector(`th[data-column-key="${CSS.escape(column.key)}"]`)?.scrollIntoView({block:"nearest",inline:"nearest"});this.view.toast(`${column.label} column added`,true);}); }
    // The settings panel's details (ColumnSettings.js): only what changed is sent (name and description in one save, the
    // other details in a second; one Undo step for both), and shown once the server has it. The default value is sent only
    // when the person edited that field and the browser could read it: a stored default is never cleared as a side effect.
    if (action === "column-settings-form") {
      const column=this.model.board.columns.find((c)=>c.key===data.key); if(!column)return;
      const label=String(data.label||"").trim(), description=String(data.description||"").trim().slice(0,500); if(!label){this.view.showDialogError("Give the column a name.");return;}
      const patch={}, relation=column.type==="connect"||column.type==="mirror";
      const field=event.target.elements?.namedItem?.("defaultValue")||null, edit=field&&window.ColumnSettings?.defaultEdit?ColumnSettings.defaultEdit(field):{edited:false,invalid:false,value:""};
      if(edit.invalid){this.view.showDialogError("The default value can't be read. Correct it or clear the field.");return;}
      if(!relation&&edit.edited&&edit.value!==String(column.defaultValue??""))patch.defaultValue=edit.value;
      if(column.key!=="serial"&&!relation&&(data.required==="on")!==Boolean(column.required))patch.required=data.required==="on";
      if(String(data.connection||"").trim()!==String(column.connection||""))patch.connection=String(data.connection||"").trim();
      const named=label!==column.label||description!==(column.description||"");
      if(!named&&!Object.keys(patch).length){this.view.closeOverlay();return;}
      this.runBusy(event.submitter,()=>this.model.groupHistory("Column settings undone",()=>{if(named)this.model.editColumn(column.key,{label,description});if(Object.keys(patch).length)this.model.updateColumnConfig({[column.key]:patch});}),()=>{this.view.closeOverlay();this.update();this.view.toast(`${label} updated for everyone on this board`,true);});
      return;
    }
    // The settings panel's Display section (G3): one Undo step; refused shapes never reach the server (the same rules run there).
    if (action === "column-format-form") {
      const column=this.model.board.columns.find((c)=>c.key===data.key); if(!column||!window.ColumnSettings)return;
      const raw=ColumnSettings.formatFromForm(column.type,data);
      const check=window.ColumnTypes?.cleanSettings?.(column.type,raw); if(check&&!check.ok){this.view.showDialogError(`Display settings ${check.message}.`);return;}
      if(JSON.stringify(column.settings||null)===JSON.stringify(check?.settings??null)){this.view.closeOverlay();return;}
      this.runBusy(event.submitter,()=>{const r=this.model.setColumnSettings(column.key,raw);return r===true?undefined:false;},()=>{this.view.closeOverlay();this.update();this.view.toast(`${column.label} display updated for everyone on this board`,true);});
      return;
    }
    if (action === "rename-column-form") { this.runBusy(event.submitter,()=>this.model.editColumn(data.key,{label:data.label,description:data.description})?undefined:false,()=>{this.view.closeOverlay();this.update();this.view.toast("Column updated",true);}); }
    if (action === "column-options-form") { this.pendingOptions={key:data.key,items:[...event.target.querySelectorAll(".option-row")].map((row)=>{const input=row.querySelector(".option-name");return {from:input.dataset.from||null,to:input.value,color:row.querySelector(".option-color")?.value||""};})}; this.applyColumnOptions(false,event.submitter); }
    if (action === "column-width-form") { const width=Number(data.width); if(!Number.isFinite(width))return; this.runBusy(event.submitter,()=>{this.model.resizeColumn(data.key,width);},()=>{this.view.closeOverlay();this.update();this.view.toast(this.model.activeView?"Width changed in this view. Save to this view to keep it.":"Column width saved");}); }
    if (action === "edit-column-form") { const column=this.model.board.columns.find((c)=>c.key===data.key); const description=String(data.description||"").trim().slice(0,500); this.model.renameColumn(data.key,data.label); this.model.updateColumnConfig({[data.key]:{visible:data.key==="serial"?true:Boolean(data.visible),required:data.key==="serial"?true:Boolean(data.required),connection:data.connection||"",...("defaultValue" in data?{defaultValue:data.defaultValue||""}:{}),...(description?{description}:{})}}); if(column&&!description)delete column.description; this.view.closeOverlay(); this.update(); this.view.toast("Column updated"); }
    if (action === "confirm-bulk-delete") { if(String(data.confirm||"").trim().toUpperCase()!=="DELETE"){this.view.showDialogError("Type DELETE to confirm.");return;} const ids=this.pendingBulkDelete||[]; this.pendingBulkDelete=null; this.deleteRecords(ids,event.submitter); return; }
    if (action === "create-view-form") { const view=this.model.createView(data.name,data.type,{personal:data.personal==="on"}); if(view){this.view.closeOverlay();this.update();this.view.toast(`View "${view.name}" created`);} return; }
    if (action === "rename-view-form") { if(this.model.renameView(data.id,data.name)){this.view.closeOverlay();this.update();this.view.toast("View renamed");} return; }
    if (action === "save-view-form") { if (this.model.saveView(data.name)) { this.view.closeOverlay(); this.update(); this.view.toast("View saved"); } }
    if (action === "profile-form") { data.name=this.auth.username; this.model.updateProfile(data); this.view.closeOverlay(); this.update(); this.view.toast("Profile updated"); }
    if (action === "description-form") { this.model.updateBoardDescription(data.description); this.view.closeOverlay(); this.update(); this.view.toast("Description saved"); }
    if(action==="paste-import-form"){if(String(data.text||"").length>10*1024*1024){this.view.showMessage("Import not ready","Pasted text is larger than 10 MB. Split it into smaller imports.");return;}try{const rows=this.parseCsv(data.text);this.model.assertImportable(rows);this.pendingImport=rows;this.view.showImportPreview(this.model,rows);}catch(error){this.view.showMessage("Import not ready",error.message);}return;}
    if (action === "workspace-settings-form") { this.model.updateWorkspace(this.model.currentWorkspaceId,data); this.update();this.view.showSettings(this.model,"workspace"); this.view.toast("Workspace updated"); }
  }
  isCollapseShortcut(event){return (event.ctrlKey||event.metaKey)&&!event.altKey&&!event.shiftKey&&String(event.key||"").toLowerCase()==="g";}
  // The board's own groups are on screen (the table view; not Group by, not the archived list) and nothing else has the keyboard.
  boardGroupsShown(){const m=this.model;return m.screen==="board"&&Boolean(m.board)&&m.currentView==="table"&&!m.groupByColumn&&!m.showArchived&&m.board.groups.length>0&&Boolean(this.root.querySelector(".board-groups tbody.board-group[data-group]:not(.view-group)"));}
  collapseShortcutActive(event,editing){
    const t=event.target;
    if(editing||t?.isContentEditable||t?.closest?.('[contenteditable=""],[contenteditable="true"],[role="dialog"],[role="menu"],dialog,.modal,.popover'))return false;
    if(document.querySelector("#overlay-root")?.children.length||document.querySelector("dialog[open]"))return false;
    return this.boardGroupsShown();
  }
  // Collapse all groups (Ctrl + G and the group menu's "Collapse all groups"): presentation only. No record, count, colour,
  // order, sort or filter changes. The collapsed state is saved like any group toggle, as a preference in this browser
  // (BoardModel.collapseAllGroups): nothing is sent to the server.
  // Focus that was inside a group's rows moves to that group's toggle, so the keyboard position isn't lost.
  collapseAllBoardGroups({via="keyboard"}={}){
    const m=this.model;if(!m.board||!m.board.groups.length)return 0;
    const active=document.activeElement, inGroup=active&&active!==document.body?active.closest?.(".board-group[data-group]"):null, focusGroup=inGroup?inGroup.dataset.group:null;
    const changed=m.collapseAllGroups(true);
    if(!changed){this.view.toast("All groups are already collapsed");return 0;}
    this.update();
    const toggle=(name)=>this.root.querySelector(`.board-group[data-group="${CSS.escape(name)}"] [data-action="group-toggle"]`);
    if(focusGroup!==null)toggle(focusGroup)?.focus();
    else if(via==="menu"||!document.activeElement||document.activeElement===document.body)this.root.querySelector('.board-group[data-group] [data-action="group-toggle"]:not(:disabled)')?.focus();
    this.view.toast(`Collapsed ${changed} group${changed===1?"":"s"}`);
    return changed;
  }
  onKeydown(event) {
    // An input method composing a character (Chinese, Japanese, Korean…): every key belongs to it, never to a shortcut.
    if (event.isComposing || event.keyCode === 229) return;
    if (this.quickSearch?.onKeydown(event)) return;
    if (this.appearance?.onKeydown(event)) return;
    if (event.target.dataset?.action === "comment-input" && this.comments?.onKeydown(event)) return;
    if(this.busy)return;
    if(event.target.closest?.(".connect-picker")&&this.connectKey(event))return;
    if(event.target.dataset?.action==="row-drag"&&event.altKey&&["ArrowUp","ArrowDown"].includes(event.key)&&this.rowDragBlocked()){event.preventDefault();this.view.toast(this.rowDragBlocked());return;}
    if(event.target.dataset?.action==="row-drag"&&event.altKey&&["ArrowUp","ArrowDown"].includes(event.key)){
      event.preventDefault();const id=this.model.idOf(event.target.dataset.id),rows=this.model.visibleRows,index=rows.findIndex(r=>r.id===id),up=event.key==="ArrowUp",target=rows[index+(up?-1:1)];
      if(target&&this.model.reorderRecord(id,target.id,up?"before":"after")){this.update();this.focusRecordControl(id,'[data-action="row-drag"]');this.view.toast("Row moved",true);}return;
    }
    const editing=event.target.matches?.('input,textarea,select,[contenteditable="true"]');
    if(!this.signedIn)return; // no shortcuts (Ctrl K included) behind a sign-in screen or gate
    if(event.target.dataset?.action==="cell-input"){this.cellInputKey(event);return;}
    if(event.target.dataset?.action==="draft-input"){this.draftKey(event);return;}
    if(event.target.classList?.contains("cell-display")&&!document.querySelector("#overlay-root")?.children.length&&this.cellKey(event))return;
    // Undo / redo for board changes — never inside text fields (their own undo stays native) or open dialogs.
    if((event.ctrlKey||event.metaKey)&&!event.altKey&&["z","y"].includes(event.key.toLowerCase())&&!editing&&!document.querySelector("#overlay-root")?.children.length&&this.model.screen==="board"){event.preventDefault();this.undoRedo(event.key.toLowerCase()==="y"||event.shiftKey);return;}
    // Every other shortcut (Quick search, the sidebar, board search, groups, new group or column, activity, export, selection,
    // help, / and N): the registry (KeyboardShortcuts.js), which leaves a key alone where it does nothing.
    if(this.shortcuts?.handle(event,{editing}))return;
    if(event.target.dataset?.action==="column-type-search"&&event.key==="Enter"){event.preventDefault();event.target.closest(".column-chooser")?.querySelector(".chooser-option:not([hidden]):not(:disabled)")?.click();return;}
    if(event.key==="Escape"){
      event.preventDefault();
      if(document.querySelector("#overlay-root [data-keep-open]"))return; // a new API token is shown only once
      if(event.target.dataset.action==="board-title-inline"){event.target.value=event.target.dataset.beforeEdit??event.target.defaultValue;event.target.blur();return;}
      const palette=Boolean(document.querySelector("#overlay-root .command-modal"));
      this.view.closeOverlay();this.setNav(false);if(palette)this.command?.restoreFocus();return;
    }
    const root=document.querySelector("#overlay-root");
    if(root?.children.length){
      const palette=root.querySelector(".command-results"), menu=root.querySelector(".popover,.profile-popover");
      const list=palette||menu;
      if(list&&["ArrowDown","ArrowUp","Enter"].includes(event.key)&&!event.target.matches('select,textarea,input[type="date"],.quick-filter-panel input')&&!(palette&&event.target.closest?.(".cc-filters"))){
        const buttons=[...list.querySelectorAll('button:not(:disabled)')].filter(b=>!b.hidden&&b.offsetParent!==null);if(!buttons.length)return;
        const index=buttons.findIndex(b=>b===document.activeElement||b.classList.contains("keyboard-selected"));
        event.preventDefault();if(event.key==="Enter"){buttons[Math.max(0,index)].click();return;}
        const next=(index+(event.key==="ArrowDown"?1:-1)+buttons.length)%buttons.length;
        buttons.forEach(b=>b.classList.remove("keyboard-selected"));buttons[next].classList.add("keyboard-selected");
        if(!palette)buttons[next].focus();else this.command?.highlight(buttons[next]);buttons[next].scrollIntoView({block:"nearest"});return;
      }
      if(event.key==="Tab"){
        const focusable=[...root.querySelectorAll('button:not(:disabled),input:not([type="hidden"]):not(:disabled),textarea,select,[tabindex="0"]')].filter(e=>!e.hidden&&e.offsetParent!==null);
        const first=focusable[0],last=focusable.at(-1);
        if(!root.contains(document.activeElement)){event.preventDefault();(event.shiftKey?last:first)?.focus();} // focus outside (the page behind is aria-hidden): back into the window
        else if(event.shiftKey&&document.activeElement===first){event.preventDefault();last?.focus();}
        else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first?.focus();}
      }return;
    }
    if(event.target.dataset.action==="resize-column"&&["ArrowLeft","ArrowRight"].includes(event.key)){event.preventDefault();const c=this.model.board.columns.find(c=>c.key===event.target.dataset.key);this.model.resizeColumn(c.key,(this.view.colWidth(c))+(event.key==="ArrowRight"?20:-20));this.update();return;}
    if(event.target.dataset.action==="board-title-inline"&&event.key==="Enter"){event.preventDefault();event.target.blur();return;}
  }

  // The file warning must be right: if this board's file list is still arriving, wait for it (briefly) first; if it
  // couldn't load, say plainly that attached files would be deleted too.
  async deleteFileInfo(ids) {
    const board=this.model.board, id=board?String(this.model.serverId(board.id)):"", hasFiles=Boolean(board?.columns.some((col)=>col.type==="files"));
    const pending=hasFiles&&this.attachmentLoads?.get(id);
    if(pending)await Promise.race([pending,new Promise((r)=>setTimeout(r,5000))]);
    return { files: board?this.model.boardFileCount(board,{recordIds:ids}):0, unknown: hasFiles&&(this.model.attachmentErrors.has(id)||this.model.attachmentLoading.has(id)||Boolean(this.model.attachmentIncomplete?.has(id))) };
  }
  async requestDeleteRecords(ids) {
    if (!ids.length) return;
    const { files, unknown } = await this.deleteFileInfo(ids);
    const n=ids.length, what=`Delete ${n} record${n===1?"":"s"}?`;
    const text=files?`The selected data will be removed from this board, and their ${files} attached file${files===1?"":"s"} will be permanently deleted. Undo can restore the records but not the files.`
      :unknown?"The selected data will be removed from this board. Any files attached to these records will be permanently deleted — Undo can restore the records but not the files."
      :"The selected data will be removed from this board. Undo remains available afterward.";
    // Connect on and another board links here: links to the deleted records are removed from the records that hold them
    // (Undo brings the records back with new IDs, not those links). Board names and counts are not shown.
    const links=!this.model.deletionTouchesLinks()?"":n===1?" Links from other boards to this record are removed; Undo can't restore them.":" Links from other boards to these records are removed; Undo can't restore them.";
    this.view.showConfirm(what,text+links,"confirm-delete-records",ids.join(","));
  }
  // Rows leave with a short slide once the server has confirmed the deletion, then the table re-renders.
  deleteRecords(ids,button=null) { if (!ids.length) return; const rows=ids.map((id)=>this.root.querySelector(`tr[data-record-context="${CSS.escape(String(id))}"]`)); this.runBusy(button,()=>this.model.remove(ids),async()=>{this.view.closeOverlay();await this.animateOut(rows.filter((tr)=>tr?.isConnected));this.update();this.view.toast(`${ids.length===1?"Record":`${ids.length} records`} deleted`,true);}); }
  static BOARD_LINKS_NOTE="Its links to and from other boards are removed; Undo can't restore them. Links are being cleaned up in the background, so other boards may still show them for a few minutes.";
  deleteBoard(id,button=null) { const links=this.model.deletionTouchesLinks(id,{board:true}); this.runBusy(button,()=>this.model.deleteBoard(id),()=>{this.view.closeOverlay();this.update();this.view.toast(links?"Board deleted · links are being cleaned up":"Board deleted",true);}); }
  globalSearch(term) { if (!term) return; const match=this.model.allRecords.find((row)=>Object.values(row).some((value)=>String(value||"").toLowerCase().includes(term.toLowerCase()))); if (!match) { this.view.showMessage("No matching items",`No item matched “${term}”.`); return; } this.model.openBoard(match.boardId,match.workspaceId); this.model.query=term; this.view.closeOverlay(); this.update(); }
  runCommand(command) {
    if(this.needsWorkspace(AppController.NO_WORKSPACE_COMMANDS.has(command)))return;
    this.model.rememberCommand(command);this.view.closeOverlay();
    if(command==="home"||command==="mywork"){this.model.openScreen(command);this.update();}
    if(command==="new-record")this.chooseBoardAction("record");
    if(command==="new-board")this.view.showBoardForm(null);
    if(command==="import")this.chooseBoardAction("import");
    // Toggle light / dark: JARC Default for the other mode, saved for this person (Phase 9C).
    if(command==="theme"){const next=document.documentElement.dataset.theme==="dark"?"light":"dark";if(this.appearance)this.appearance.setMode(next);else this.model.updateSetting("theme",next);this.update();this.appearance?.save();}
    if(command==="shortcuts")this.view.showShortcuts();
    if(command==="notifications")this.view.showNotifications(this.model);
    if(command==="profile")this.view.showProfileSettings(this.model);
    if(command==="settings")this.view.showSettings(this.model);
    // Command Center (Phase 14): Appearance settings and board views, through the same model calls as the toolbar.
    if(command==="appearance"){this.model.updateSetting("settingsSection","appearance");this.view.showSettings(this.model,"appearance");}
    const onBoard=this.model.screen==="board"&&this.model.board;
    if(command.startsWith("view:")&&onBoard){const type=command.slice(5);if(type==="table"&&!this.model.activeView&&!this.model.showArchived)this.model.openMainTable();else{this.model.setView(type);this.model.showArchived=false;}this.update();}
    if(command.startsWith("saved-view:")&&onBoard){const id=command.slice(11);if((this.model.board.savedViews||[]).some((v)=>String(v.id)===id)){this.model.applyView(id);this.update();}else this.view.toast("That view no longer exists.");}
  }

  focusItem(id) { requestAnimationFrame(()=>{ const cell=this.cellButton(id,"serial"); cell?.scrollIntoView({block:"nearest",inline:"nearest"}); cell?.focus(); }); }
  loadAvatar(file) { if(!file)return; if(file.size>1024*1024){this.view.showMessage("Photo is too large","Choose an image smaller than 1 MB.");return;} const reader=new FileReader(); reader.onload=()=>{this.model.setAvatar(reader.result);this.view.showProfileSettings(this.model);this.view.toast("Profile photo updated");}; reader.onerror=()=>this.view.showMessage("Photo not loaded","The selected image could not be read."); reader.readAsDataURL(file); }
  // Spreadsheet formula injection. A cell starting with = + - @, a tab, a carriage return or a line feed, or the
  // full-width ＝ ＋ － ＠, can run as a formula in Excel, Sheets or LibreOffice, so it is exported with a leading
  // apostrophe. Only the exported file changes: stored values never do. Every cell goes through here: headers, text,
  // option labels, People and Connect names, Mirror values. The one (narrow) exemption: a valid plain number in a
  // Number column (-5, -0.25) stays a number, so negative amounts still add up; "-5 kg" or "-1+2" there is prefixed.
  csvCell(value,column=null){ let text=String(value??""); const plainNumber=column?.type==="number"&&/^-?\d+(\.\d+)?$/.test(text.trim()); if(!plainNumber&&/^[=+\-@\t\r\n＝＋－＠]/.test(text))text="'"+text; return `"${text.replaceAll('"','""')}"`; }
  // Exports are async-shaped so a future server-generated export can replace them without changing callers.
  csvHeader(){return this.model.board.columns.map((field)=>this.csvCell(field.label)).join(",");}
  // Connect / Mirror: the names / mirrored values already loaded, "[partial]" when the server stopped at one of its bounds, and
  // "[restricted]" for a column whose linked board this person can't open (never IDs or a count). Owner decision 2026-12-04
  // (supersedes the Connect-on "[unavailable]" of 2026-12-01): permission denied is ALWAYS "[restricted]", Connect on or off, and it
  // is decided FIRST — the server reports a deleted, missing or existing-but-inaccessible linked board alike as restricted to a reader
  // not authorized for it, and sends no cells, names, counts or values for it, so the cell is the same whatever the source's state.
  // "[linked board deleted]" for a broken column / its Mirrors only for someone authorized for the deleted board's former context.
  csvLine(row){const m=this.model;return m.board.columns.map((field)=>{
    if(field.type==="connect"||field.type==="mirror"){
      // FIRST, before any /related state: the server's restrictedColumns for this board (records pages, and /related answers
      // through the adapter), so a restricted column is "[restricted]" even before the first /related answer or after one fails.
      // That list also holds deleted-board columns (left out of the cells alike); only the server's brokenColumns, sent solely to a
      // reader authorized for the deleted board's former context, turns one into "[linked board deleted]". Nothing is inferred here.
      // (BoardModel.accessState: the same state the cells, toasts and column settings show.)
      const access=m.accessState?m.accessState(field.key):m.relatedAccess?.(field.key);
      if(access==="restricted")return this.csvCell("[restricted]");
      if(access==="broken"||access==="connect-broken")return this.csvCell("[linked board deleted]");
      // A Mirror that can't be shown (switched off, not available for this board, or unavailable for another reason): marked, never
      // an empty cell that would look like "no value".
      if(field.type==="mirror"&&(access==="unavailable"||access==="mirror-off"||access==="mirror-out-of-scope"))return this.csvCell("[unavailable]");
      // Mirror export precedence (no-leak order; Column plan doc 43 §8.3). Each step is decided only if the ones before it didn't:
      //   1. restricted (column-level; the server decides it before anything else) → "[restricted]", Connect on or off (owner
      //      decision 2026-12-04), whatever this row's load state and whatever the source's state (exists, deleted, missing, valued).
      //      Checked first from the server's restrictedColumns (records page; above), so it holds before the first /related answer
      //      and after a failed one, then from the /related answer;
      //   2. broken / connect-broken (Connect on) → "[linked board deleted]";
      //   3. unavailable for any server reason (its Connect or source column missing, a source type it can't show, relations
      //      unavailable, JARC_MIRROR_COLUMNS off / out of scope) → "[unavailable]";
      //   4. no value in this browser for this row (never drawn on screen, its request pending or failed) → "[not loaded]"; a value the
      //      server didn't work out because it stopped at a bound → "[partial]" (as before);
      //   5. loaded, permitted and empty → a blank cell (the ONLY case that exports a blank);
      //   6. the value (with its [shortened] / [+N more] / [partial] marks).
      // Steps 4–6 are reached only for a column the server didn't report restricted, so "[not loaded]" vs "[unavailable]" vs a value
      // never says whether a source this reader can't see exists or holds a value. Before the first answer for this board, access
      // is unknown and no row is loaded: every Mirror cell is "[not loaded]" for every reader alike. These marks DISCLOSE an
      // incomplete export; they don't complete it (only rows already loaded on screen have values).
      // 3b. also "[unavailable]" without asking the server, from this board's own settings only (no linked board is involved, so no
      //     permission is at stake): a Mirror whose Connect column is missing on this board (the server's connect-missing; with no
      //     Connect column at all no /related request is ever made), or a browser that doesn't read relations (not server mode).
      if(field.type==="mirror"){
        const via=m.board.columns.find((c)=>c.key===field.mirror?.via);
        if(!via||via.type!=="connect"||m.relationsReadable===false)return this.csvCell("[unavailable]");
        const values=m.relatedCached?.(row); // a failed request is cached as { values: {}, error: true }: no key → not loaded
        if(!values||!Object.hasOwn(values,field.key))return this.csvCell(values&&m.relatedPartial?.(row,field.key)?"[partial]":"[not loaded]");
      }
      // An authorized Connect cell whose linked names aren't here for this row (no complete /related answer for it, no bound
      // reason): "[not loaded]", never the screen's "linked record" placeholders, which read like names. With a complete answer a
      // link without a name is a record that no longer exists (left out, as on screen); with a bound hit the names known so far
      // are exported with "[partial]" (below).
      if(field.type==="connect"&&typeof m.valueList==="function"&&typeof m.linkedName==="function"){
        const ids=m.valueList(row[field.key]),named=ids.map((id)=>m.linkedName(id)?.name).filter((n)=>typeof n==="string"&&n);
        if(named.length<ids.length&&!m.relatedKnown?.(row,field.key)&&!m.relatedPartial?.(row,field.key))return this.csvCell("[not loaded]");
      }
      let text=field.type==="connect"?(typeof m.linkedName==="function"?m.valueList(row[field.key]).map((id)=>m.linkedName(id)?.name).filter((n)=>typeof n==="string"&&n).join(", "):m.valueText(field,row[field.key])):(()=>{const v=m.relatedCached?.(row)?.[field.key];return Array.isArray(v)?v.join(", "):v===null||v===undefined?"":String(v);})();
      // m-2 (review 32b): linked names shortened for display (Connect on, > 200 characters) are marked in the export too.
      if(field.type==="connect"&&m.connectOn&&(m.valueList?.(row[field.key])||[]).some((id)=>m.linkedName?.(id)?.truncated))text=`${text}${text?" ":""}[shortened]`;
      const cut=field.type==="mirror"&&m.connectOn?m.relatedListTruncated?.(row,field.key):null;
      if(cut)text=`${text}${text?" ":""}${cut.total>cut.shown?`[+${cut.total-cut.shown} more]`:"[shortened]"}`;
      if(m.relatedPartial?.(row,field.key))text=`${text}${text?" ":""}[partial]`;
      return this.csvCell(text);
    }
    // O-2: a Files cell stores nothing; its files are the board's attachment list (loaded once per board). Export the file names
    // as Copy gives them (no IDs, links or download addresses). While that list is loading, failed or was never loaded, the
    // browser can't tell which records have files: "[not loaded]", never a blank that reads as "no files". A cut-off list (over
    // the server's 20,000 files per board) can't show which records are complete: the names it has, then "[partial]".
    if(field.type==="files"){const id=String(m.serverId(m.board?.id));const loaded=m.attachmentBoards?.has(id)&&!m.attachmentLoading?.has(id)&&!m.attachmentErrors?.has(id);
      if(!loaded)return this.csvCell("[not loaded]");const names=m.copyValue(row,field);return this.csvCell(m.attachmentIncomplete?.has(id)?`${names}${names?" ":""}[partial]`:names);}
    return this.csvCell(m.isMultiColumn(field)?m.valueText(field,row[field.key]):row[field.key],field);
  }).join(",");}
  csvFileName(){return `${this.model.board.name.toLowerCase().replace(/[^a-z0-9]+/g,"-")||"board"}.csv`;}
  async exportCsv(rows=this.model.visibleRows,label="Board exported") { const csv=[this.csvHeader(),...rows.map((row)=>this.csvLine(row))].join("\n"); if(this.download(new Blob([csv],{type:"text/csv"}),this.csvFileName()))this.view.toast(`${label} · ${rows.length.toLocaleString()} record${rows.length===1?"":"s"}`); }
  // Every record of the view, however many, built page by page. A failure downloads nothing, and the message says how many arrived.
  async exportWholeView(){
    const view=this.model.serverView, total=view.total, name=this.csvFileName(); let parts=[this.csvHeader()];
    this.view.toast(`Preparing ${(total||0).toLocaleString()} records…`);
    try{
      const count=await this.model.eachMatchingPage((rows,sofar)=>{for(const row of rows)parts.push(this.csvLine(row));if(total>5000&&sofar%5000===0)this.view.toast(`Preparing… ${sofar.toLocaleString()} of ${total.toLocaleString()} records`);});
      if(this.download(new Blob([parts.join("\n")],{type:"text/csv"}),name))this.view.toast(this.model.query.trim()&&!view.query.q?`${count.toLocaleString()} matching record${count===1?"":"s"} exported`:count===total?`All ${count.toLocaleString()} records exported`:`${count.toLocaleString()} records exported. The view had ${(total||0).toLocaleString()} when the export began, and records changed while it ran.`);
    }catch{this.view.toast("The export didn't finish. Nothing was downloaded.");}
    finally{parts=null;}
  }
  async exportBackup() { const backup=JSON.stringify(this.model.createBackup(),null,2); if(this.download(new Blob([backup],{type:"application/json"}),"jarc-database-backup.json"))this.view.toast("Full backup exported"); }
  async importData(file) {
    if(!file)return;
    try{
      if(file.size>10*1024*1024)throw Error("Choose a file smaller than 10 MB.");
      const text=await file.text(), isCsv=file.name.toLowerCase().endsWith(".csv");
      let data; if(isCsv)data=this.parseCsv(text); else { try{data=JSON.parse(text);}catch{throw Error("This file isn't valid JSON. Choose a JARC backup (.json), a JSON list of records, or a CSV file.");} }
      if(!isCsv&&data&&typeof data==="object"&&!Array.isArray(data)&&"workspaces" in data){
        const summary=this.model.validateBackup(data); // throws a readable reason before anything changes
        this.pendingBackup=data;this.view.showConfirm("Restore workspace backup?",`This replaces your current data with ${summary.workspaces} workspace${summary.workspaces===1?"":"s"}, ${summary.boards} board${summary.boards===1?"":"s"} and ${summary.records} record${summary.records===1?"":"s"}. Download a full backup from Settings → Data first. You can undo a restore during this session.`,"restore-backup","","Restore backup");return;
      }
      const rows=Array.isArray(data)?data:data?.rows;this.model.assertImportable(rows);
      this.pendingImport=rows;this.view.showImportPreview(this.model,rows);
    }catch(error){this.view.showMessage("Import not ready",error.message);}
  }

  parseCsv(text) {
    const rows=[];let row=[],cell="",quoted=false;const source=text.replace(/^\uFEFF/,"");
    for(let i=0;i<source.length;i++){
      const c=source[i];if(c==='"'&&quoted&&source[i+1]==='"'){cell+='"';i++;}
      else if(c==='"')quoted=!quoted;
      else if(c===','&&!quoted){row.push(cell);cell="";}
      else if((c==='\n'||c==='\r')&&!quoted){if(c==='\r'&&source[i+1]==='\n')i++;row.push(cell);if(row.some(v=>v.trim()))rows.push(row);row=[];cell="";}
      else cell+=c;
    }
    if(quoted)throw Error("CSV has an unclosed quoted field.");row.push(cell);if(row.some(v=>v.trim()))rows.push(row);
    if(rows.length<2)throw Error("Include a header row and at least one record.");
    const headers=rows.shift().map(v=>v.trim());if(headers.some(h=>!h)||new Set(headers).size!==headers.length)throw Error("Each column needs a unique, non-empty header.");
    return rows.map((r,i)=>{if(r.length!==headers.length)throw Error("Row "+(i+2)+" has "+r.length+" values; expected "+headers.length+".");return Object.fromEntries(headers.map((h,j)=>[h,r[j]]));});
  }

  download(blob,filename) { try { const url=URL.createObjectURL(blob),link=document.createElement("a"); link.href=url; link.download=filename; link.click(); setTimeout(()=>URL.revokeObjectURL(url),500); return true; } catch(error) { this.view.showMessage("Export failed",`The file could not be created in this browser (${error.message}). Try again, or use a different browser.`); return false; } }
  chooseBoardAction(action) {
    if(this.needsWorkspace(false))return;
    if(this.model.screen==="board"&&this.model.board&&!this.model.board.archived){action==="import"?this.view.showImport(this.model):this.showQuickCreate();return;}
    const boards=this.model.workspaces.filter(w=>!w.archived).flatMap(w=>w.boards.filter(b=>!b.archived).map(b=>({...b,workspaceId:w.id,workspaceName:w.name})));
    const fromFile=action==="import"&&this.view.canImportFile(this.model);
    this.view.overlay(`<div class="modal small-modal"><div class="modal-head"><h2>${fromFile?"Import data":action==="import"?"Import into a board":"Create a record in…"}</h2>${this.view.closeButton()}</div><div class="choice-list">${fromFile?`<button data-action="xl-import-new">${icon("import")}<span><strong>New board from a file</strong><small>Excel or CSV, in ${this.view.escape(this.model.workspace.name)}</small></span></button>`:""}${boards.map(b=>`<button data-action="choose-board-action" data-mode="${this.view.attr(action)}" data-id="${this.view.attr(b.id)}" data-workspace="${this.view.attr(b.workspaceId)}">${icon("board")}<span><strong>${this.view.escape(b.name)}</strong><small>${this.view.escape(b.workspaceName)}</small></span></button>`).join("")||'<p>Create a board first to add records.</p><button data-action="new-board" class="button primary">Create board</button>'}</div></div>`);
  }
  toggleSidebar(){document.body.classList.toggle("nav-collapsed");window.jarcStorage.setPreference("navCollapsed",document.body.classList.contains("nav-collapsed")?"1":"0");}
  waitsUnconfirmed(){ const f=this.model.failure; return Boolean(f&&"unconfirmed" in f?f.unconfirmed:window.jarcStorage?.unconfirmed||this.model.storage?.unconfirmed); }
  saveFeedback(){
    this.syncPendingMarks();
    const button=this.root.querySelector(".save-state");if(!button)return;
    const state=this.model.saveState||"saved";button.classList.toggle("save-error",state==="error");
    const offline=window.jarcStorage?.connection==="offline"; document.body.classList.toggle("storage-offline",offline);
    const live=this.liveState, server=["api","resource"].includes(this.model.storage.adapter.mode);
    const uploading=this.activeUploads();
    // PE-1: "unconfirmed" — the last save was sent but never answered (it may have been saved); "checking" — Retry is checking the server.
    // The failure that waits decides: a later dialog's own outcome (storage.unconfirmed) says nothing about it.
    const unconfirmed=state==="error"&&this.waitsUnconfirmed();
    // O-3: keptConflict — typed values kept after a colleague's change won (a 409 / 404, or a live update): "conflict" until Review.
    // O-1: keptEdits — typed values kept, no longer pending: "kept" (Review), like the new records MINOR-1 keeps.
    const edits=this.keptEdits?.length||0, creates=this.unsavedCreates?.length||0, keptConflict=Boolean(this.keptConflict&&edits);
    const shown=this.retrying?"checking":offline||live==="offline"?"offline":this.conflictState?"conflict":state==="error"?(unconfirmed?"unconfirmed":"error"):state==="saving"?"saving":keptConflict?"conflict":uploading?"uploading":creates||edits?"kept":live==="reconnecting"||live==="connecting"?"reconnecting":live==="polling"?"polling":live==="live"?"live":"saved";
    // O-1: a failed or unconfirmed cell change names its cell ("Notes on R-2"), and its tooltip the typed value.
    const pend=state==="error"?this.model.pendingSummary?.():null, named=pend?`${AppView.clip(pend.label,40)} on ${AppView.clip(pend.record,40)}${pend.count>1?` and ${pend.count-1} more`:""}`:"";
    const esc=(x)=>this.view.escape(x), unsure=edits?this.keptUnconfirmed():""; // M2: values from a save JARC couldn't confirm
    const labels={checking:"Checking the connection…",unconfirmed:named?`Couldn't confirm ${esc(named)} · Check`:"Couldn't confirm the last save · Check",kept:creates&&edits?"<i></i> Values kept · Review":edits?(unsure==="all"?`<i></i> Unconfirmed change${edits===1?"":"s"} kept · Review`:unsure?"<i></i> Changes kept · Review":`<i></i> Unsaved change${edits===1?"":"s"} kept · Review`):`<i></i> Unconfirmed new record${creates===1?"":"s"} · Review`,offline:"Offline — changes can't be saved",conflict:this.conflictState?"Conflict — review the change":"Changed by someone else · Review",error:named?`Couldn't save ${esc(named)} · Retry`:"Couldn't save · Retry",saving:"Saving…",uploading:`<span class="save-spinner" aria-hidden="true"></span> Uploading ${uploading} file${uploading===1?"":"s"}…`,reconnecting:"<i></i> Saved · Reconnecting…",polling:"<i></i> Saved · Checking for updates",live:"<i></i> Saved · Live",saved:`<i></i> ${server?"Saved":navigator.onLine?"Saved locally":"Offline · saved locally"}`};
    const tips={checking:"Checking that the JARC server can be reached before anything is sent again.",kept:creates>1?`JARC couldn't confirm ${creates.toLocaleString("en-US")} new records and didn't send them again. What you typed is kept in this tab until you lock or sign out. Click to copy it, check the board, or create them again.`:"JARC couldn't confirm a new record and didn't send it again. What you typed is kept in this tab until you lock or sign out. Click to copy it, check the board, or create it again.",unconfirmed:"The server didn't answer in time, so JARC can't tell whether your last change was saved. Click to check the server and try again safely.",offline:"No connection. Changes can't be saved until you're back online. JARC checks the connection by itself and carries on once the server answers.",conflict:"Someone else changed what you were editing.",error:"The last change wasn't saved. Click to try again.",saving:"Saving to JARC…",reconnecting:"Everything is saved. Reconnecting to live updates…",polling:"Everything is saved. Live updates are unavailable, so JARC checks for changes every 20 seconds.",live:"Everything is saved. Colleagues' changes appear automatically.",saved:server?"Everything is saved.":"Saved in this browser."};
    tips.uploading=`Uploading ${uploading} file${uploading===1?"":"s"}. Files appear for everyone once each upload finishes.`;
    const ops=this.keptOperations(); // pins, deletes and group changes are not "values"
    const editsWhat=ops?`${edits===1?"A change you made":"Changes you made"} ${unsure==="all"?"couldn't be confirmed (check the board)":unsure?"weren't saved or couldn't be confirmed (check the board)":edits===1?"wasn't saved":"weren't saved"} and ${edits===1?"is":"are"}`:unsure==="all"?`JARC couldn't confirm whether ${edits===1?"a value you typed was":"values you typed were"} saved (check the board), and ${edits===1?"it is":"they are"}`:unsure?"Values you typed weren't saved or JARC couldn't confirm them (check the board), and they are":`${edits===1?"A value you typed wasn't":"Values you typed weren't"} saved and ${edits===1?"is":"are"}`;
    const editsTip=`${editsWhat} no longer waiting for Retry. JARC never saves ${edits===1?"it":"them"} by itself: ${ops?`${edits===1?"it is":"they are"} listed`:"what you typed is kept"} in this tab until you lock or sign out. Click to review ${ops?"":"and copy "}${edits===1?"it":"them"}.`;
    if(edits)tips.kept=creates?`${tips.kept} ${editsTip}`:editsTip;
    if(keptConflict&&!this.conflictState)tips.conflict=`Someone else changed or deleted a record ${unsure?"while your change was waiting (JARC couldn't confirm whether yours was saved: check the board)":"before your change was saved"}, so JARC shows their version. What you typed is kept in this tab until you lock or sign out. Click to review and copy it.`;
    if(named){ const v=`“${AppView.clip(pend.value,80)||"empty"}”`; tips.error=`${tips.error} Not saved yet: ${named}, ${v}.`; tips.unconfirmed=`${tips.unconfirmed} Not confirmed yet: ${named}, ${v}.`; }
    // Values kept while a failure waits for Retry stay reachable: the message's Review button, and Review once this one is saved.
    if(edits&&(shown==="error"||shown==="unconfirmed")){ const more=` JARC also keeps ${ops?(edits===1?"a change":`${edits} changes`):edits===1?"a value":`${edits} values`} you ${ops?"made":"typed"} earlier: review ${edits===1?"it":"them"} from the message, or from this status once this change is saved.`; tips.error+=more; tips.unconfirmed+=more; }
    const rendered=`${uploading}|${labels[shown]}|${tips[shown]}`;
    if(button.dataset.state===shown&&button.dataset.rendered===rendered)return; // unchanged: no flicker
    button.dataset.state=shown;
    const settled=["saving","uploading"].includes(this.lastSaveShown)&&["live","saved","polling","reconnecting"].includes(shown);
    button.innerHTML=labels[shown]; button.title=tips[shown]; button.setAttribute("aria-label",tips[shown]); button.dataset.rendered=rendered;
    if(settled)this.view.play(button,"just-saved");
    this.lastSaveShown=shown;


  }
  onContextMenu(event){
    const row=event.target.closest('[data-record-context]'),board=event.target.closest('[data-board-context]'),workspace=event.target.closest('[data-action="workspace-menu"]');
    if(!row&&!board&&!workspace)return;event.preventDefault();
    if(row)this.view.showRecordMenu(this.model.rows.find(r=>r.id===this.model.idOf(row.dataset.recordContext)));
    else if(board){this.boardMenuWorkspace=board.dataset.workspace||this.model.currentWorkspaceId;this.view.showBoardMenu(this.model.workspaces.find(w=>w.id===this.boardMenuWorkspace).boards.find(b=>b.id===board.dataset.boardContext));}
    else this.view.overlay(`<div class="modal small-modal"><div class="modal-head"><h2>${this.view.escape(this.model.workspace.name)}</h2>${this.view.closeButton()}</div><div class="choice-list"><button data-action="workspace-manage">Rename and customize</button><button data-action="settings-section" data-section="members">Manage local members</button><button data-action="archive-workspace" data-id="${this.view.attr(this.model.workspace.id)}" data-archived="1">Archive workspace</button><button class="danger" data-action="request-delete-workspace" data-id="${this.view.attr(this.model.workspace.id)}">Delete workspace</button></div></div>`);
    const pop=this.root.querySelector('.popover');if(pop){pop.style.left=Math.min(event.clientX,innerWidth-260)+"px";pop.style.top=Math.min(event.clientY,innerHeight-340)+"px";pop.style.right="auto";}
  }
  startRowDrag(event){
    const row=event.target.closest('.editable-table tr[data-record-context]');
    const handle=event.target.closest('[data-action="row-drag"]');
    if(!row||event.button!==0||(!handle&&event.target.closest('input,textarea,select,button,a,[contenteditable]')))return;
    if(!handle&&event.pointerType==='touch')return;
    const blocked=this.rowDragBlocked(); if(blocked){ if(handle){event.preventDefault();this.view.toast(blocked);} return; }
    event.preventDefault();
    const id=this.model.idOf(row.dataset.recordContext),board=this.model.board,startX=event.clientX,startY=event.clientY,wrap=row.closest('.table-wrap');
    let active=false,ghost=null,target=null,position='before',x=startX,y=startY,frame;
    const clearMarks=()=>this.root.querySelectorAll('.row-drop-before,.row-drop-after').forEach(r=>r.classList.remove('row-drop-before','row-drop-after'));
    const locate=()=>{
      clearMarks();target=null;
      const element=document.elementFromPoint(x,y)?.closest('tr[data-record-context]');
      if(!element||element===row||element.closest('.table-wrap')!==wrap)return;
      const source=this.model.rows.find(r=>r.id===id),other=this.model.rows.find(r=>r.id===this.model.idOf(element.dataset.recordContext));
      if(!source||!other||Boolean(source.pinned)!==Boolean(other.pinned))return;
      if(this.model.grouped&&this.model.groupColumn&&(source[this.model.groupColumn.key]||'')!==(other[this.model.groupColumn.key]||''))return;
      const bounds=element.getBoundingClientRect();position=y<bounds.top+bounds.height/2?'before':'after';target=other.id;element.classList.add('row-drop-'+position);
    };
    const tick=()=>{
      if(!active)return;
      const bounds=wrap.getBoundingClientRect();
      if(x>=bounds.left&&x<=bounds.right){
        if(y<bounds.top+45&&y>bounds.top-20)wrap.scrollTop-=9;
        else if(y>bounds.bottom-45&&y<bounds.bottom+20)wrap.scrollTop+=9;
        if(y<60)window.scrollBy(0,-9);else if(y>innerHeight-60)window.scrollBy(0,9);
      }
      locate();frame=requestAnimationFrame(tick);
    };
    const move=e=>{
      if(e.pointerId!==event.pointerId)return;x=e.clientX;y=e.clientY;
      if(!active&&Math.hypot(x-startX,y-startY)<6)return;
      e.preventDefault();
      if(!active){active=true;row.classList.add('row-dragging');document.body.classList.add('is-row-dragging');ghost=document.createElement('div');ghost.className='row-drag-preview';ghost.textContent=this.model.rows.find(r=>r.id===id)?.serial||'Move record';document.body.append(ghost);tick();}
      ghost.style.left=Math.max(8,Math.min(x+18,innerWidth-250))+'px';ghost.style.top=Math.max(8,Math.min(y+12,innerHeight-50))+'px';locate();
    };
    const cleanup=()=>{cancelAnimationFrame(frame);clearMarks();row.classList.remove('row-dragging');document.body.classList.remove('is-row-dragging');ghost?.remove();document.removeEventListener('pointermove',move);document.removeEventListener('pointerup',up);document.removeEventListener('pointercancel',cancel);document.removeEventListener('keydown',key);window.removeEventListener('blur',cancel);};
    const cancel=()=>{cleanup();handle?.focus();};
    const key=e=>{if(e.key==='Escape'){e.preventDefault();e.stopImmediatePropagation();cancel();}};
    const up=e=>{if(e.pointerId!==event.pointerId)return;const moved=active&&target!==null&&board===this.model.board;cleanup();if(moved&&this.model.reorderRecord(id,target,position)){this.update();this.root.querySelector('[data-action="row-drag"][data-id="'+id+'"]')?.focus();this.view.toast('Row order saved',true);}};
    document.addEventListener('pointermove',move,{passive:false});document.addEventListener('pointerup',up);document.addEventListener('pointercancel',cancel);document.addEventListener('keydown',key);window.addEventListener('blur',cancel);
  }

  startResize(event){
    const handle=event.target.closest('[data-action="resize-column"]');if(!handle)return;event.preventDefault();
    const key=handle.dataset.key,th=handle.closest('th'),start=event.clientX,width=th.getBoundingClientRect().width;
    const table=th.closest("table"),columnsWidth=parseFloat(table?.style.getPropertyValue("--columns-width"))||0;
    const move=e=>{const next=Math.max(100,Math.min(600,width+e.clientX-start));th.style.width=th.style.minWidth=next+"px";if(columnsWidth)table.style.setProperty("--columns-width",`${columnsWidth-width+next}px`);};
    const up=e=>{document.removeEventListener("pointermove",move);document.removeEventListener("pointerup",up);this.model.resizeColumn(key,width+e.clientX-start);};
    document.addEventListener("pointermove",move);document.addEventListener("pointerup",up,{once:true});
  }
  enhanceOverlay(){
    const root=this.root.querySelector('#overlay-root');if(!root?.children.length){this.root.querySelector(".app-shell")?.removeAttribute("aria-hidden");return;}
    if(this.navOpen)this.setNav(false,{restoreFocus:false});
    const panel=root.querySelector('.modal,.record-drawer,.settings-window,.settings-drawer,.popover,.profile-popover');if(!panel)return;
    if(panel.dataset.enhanced)return;panel.dataset.enhanced="1";
    panel.setAttribute("role","dialog");panel.setAttribute("aria-modal","true");if(!panel.getAttribute("aria-label")||panel.querySelector('h2'))panel.setAttribute("aria-label",panel.querySelector('h2')?.textContent||panel.getAttribute("aria-label")||"Actions");
    if(!this.overlayReturnFocus?.isConnected)this.overlayReturnFocus=document.activeElement;
    panel.querySelectorAll('button.icon-button:not([aria-label])').forEach(b=>b.setAttribute('aria-label',b.title||'Close'));
    const pop=panel.matches('.popover,.profile-popover');
    // The page behind a window is hidden from screen readers (aria-hidden) rather than made inert: on a large board inert
    // costs 150-320 ms on every open and close (style recalculation of the whole page). Keyboard focus stays in the
    // window (Tab trap in onKeydown), the window is aria-modal, and its full-screen backdrop takes every click and tap.
    if(!pop)this.root.querySelector(".app-shell")?.setAttribute("aria-hidden","true");else this.root.querySelector(".app-shell")?.removeAttribute("aria-hidden");
    if(pop&&this.lastTrigger?.isConnected){const r=this.lastTrigger.getBoundingClientRect();panel.style.left=Math.max(8,Math.min(r.left,innerWidth-panel.offsetWidth-12))+"px";panel.style.top=Math.max(8,Math.min(r.bottom+6,innerHeight-panel.offsetHeight-12))+"px";panel.style.right="auto";}
    requestAnimationFrame(()=>{const focus=panel.querySelector('[autofocus]')||panel.querySelector('input:not([type="hidden"]),select,textarea')||panel.querySelector('button');focus?.focus();});
  }
  refreshCommentIndicators(){document.querySelectorAll('[data-action="open-updates"]').forEach((b)=>{const row=this.model.rows.find((r)=>String(r.id)===b.dataset.id);if(row)b.outerHTML=this.view.commentButton(this.model,row);});}
  guard(action){if(this.busy)return;try{action();}catch(error){this.view.showMessage("Action could not be completed",error.message);}}

  // ---- Async persistence (Stage 8)
  // An optimistic change failed to save: the model has already rolled back to the last saved state. Redraw, explain,
  // and offer a single user-triggered Retry when it can help. Busy (pessimistic) operations report in their dialog.
  onRollback(detail){
    const kept=this.keepUnsavedCreates(); // MINOR-1: before anything else (a busy dialog or a later save must not lose them)
    const keptEdits=this.keepEdits(detail?.keptEdits); // O-1 / O-3: the same for typed cell values that stop being pending
    if(this.busy&&this.ready){ this.rolledWhileBusy=true; (this.keptWhileBusy||=[]).push(...keptEdits); } // drawn when the dialog's work ends (drawMissedRollback)
    if(this.busy||!this.ready)return;
    // A column change the server refused (PATCH columns, Undo of a type change…): nothing was changed and retrying
    // can't help, so the failed attempt is dropped and the same refusal dialog as Change type explains why.
    // FU-LOCK-IN-FLIGHT: behind Microsoft's sign-in screen neither is told in a dialog or a message; the Lock screen says "refused".
    const hidden=this.behindSignIn, refusedBehind=()=>{ if(hidden&&this.lockSaving)this.lockSaving.refused=true; };
    if(detail?.code===StorageError.CODES.CONVERSION_REFUSED){
      this.model.discardFailedSave?.(); refusedBehind(); this.update(); this.saveFeedback();
      if(hidden)return;
      const column=this.model.board?.columns.find((c)=>c.key===detail.columnKey), to=detail.details?.to&&this.model.columnType(detail.details.to);
      this.view.showConversionRefused({column:column?.label||"",target:to?.label||"",details:detail.details||StorageError.conversionDetails(null)});
      return;
    }
    // Connect on: a move the server refused (403: links the mover can't open, or no edit right there; 400: columns that don't match).
    // Nothing moved; retrying can't help, so the attempt is dropped and the reason said once.
    const moveText=detail?.op==="moveRecord"&&this.model.serverMoves?this.moveRefusalMessage(detail):"";
    if(moveText){this.model.discardFailedSave?.();refusedBehind();this.update();this.saveFeedback();if(hidden)return;document.querySelectorAll('.toast[data-kind="save-error"]').forEach((t)=>t.remove());const t=this.view.toast(moveText);if(t)t.dataset.kind="save-error";return;}
    this.update();
    // The cell(s) of the refused record change: marked for a few seconds, so the person sees which value went back.
    const refused=this.model.refusedChange;
    if(refused&&(refused.boardId==null||String(refused.boardId)===String(this.model.board?.id)))for(const field of refused.fields.slice(0,20))this.flashCell(this.model.idOf(refused.recordId),field,"save-refused-flash",4000);
    // Resource mode already loaded the server's latest copy after a conflict, so the message says so.
    let info=detail?.refreshed?StorageError.describeRefreshed(detail.code):StorageError.describe(detail?.code);
    // Never sent: the change before it was refused (BoardModel.save). Retry sends it for the first time.
    if(detail?.code===StorageError.CODES.CANCELLED)info={...info,retryable:true,message:`${AppController.NOT_SENT} Use Retry to send it.`};
    // PE-1: sent but never answered — the server may have saved it. Never "wasn't saved"; Retry checks the server first.
    if(!detail?.refreshed&&detail?.code!==StorageError.CODES.CANCELLED&&this.model.storage?.unconfirmed){ info=StorageError.describeUnconfirmed(detail?.code); if(kept){ const n=this.unsavedNow?.added||1; info={...info,message:`${info.message} What you typed in ${n===1?"the new record":`the ${n.toLocaleString("en-US")} new records`} is kept in this tab until you lock or sign out: after Retry, click the save status to review it.${this.unsavedLimitText(this.unsavedNow?.dropped)}`}; } }
    // A Retry of such a change that the server then refused as changed: most likely the first attempt had gone through.
    else if(detail?.refreshed&&this.unconfirmedRetryAt&&Date.now()-this.unconfirmedRetryAt<60000)info={...info,message:"JARC loaded the latest version from the server. Your earlier change may already have been saved — check it before making it again."};
    this.unconfirmedRetryAt=0;
    // A refused link / email / phone value from a cell just edited: say what the server expects for that type.
    // The server's reason (details.reason) decides the wording; without one, the type of the cell just edited.
    if(detail?.code===StorageError.CODES.VALIDATION_ERROR){
      const recent=this.lastTypedEdit&&Date.now()-this.lastTypedEdit.at<60000?this.lastTypedEdit:null;
      const typed=this.valueRefusalMessage(detail.details,recent)||(recent&&this.typedValidationMessage(recent.type)?`${recent.label} not saved: ${this.typedValidationMessage(recent.type)}`:"");
      if(typed){info={...info,message:typed};this.lastTypedEdit=null;}
    }
    // O-3: a refused (stale) cell change is a CONFLICT, not a failed save: their version is shown, and the typed values are kept
    // and offered (Review) — never applied by themselves. O-1: an earlier failure this one replaced: its typed values are named.
    let action=info.retryable?{label:"Retry",onClick:()=>this.retrySave()}:false;
    if(keptEdits.length&&detail?.refreshed&&keptEdits.some((x)=>x.conflict)){ info={...info,message:this.keptEditsMessage(keptEdits)}; action=this.keptReviewAction(keptEdits); }
    else if(detail?.unsendable){ this.unsendableRetry=true; info={...info,message:`${detail.unconfirmed?"JARC couldn't confirm whether your change was saved, and sending it again could lose or double a record, so it wasn't sent again.":"JARC couldn't send the waiting changes together, so Retry no longer has them."}${keptEdits.length?` ${this.keptEditsMessage(keptEdits)}`:""}`}; action=keptEdits.length?this.keptReviewAction(keptEdits):false; }
    else if(keptEdits.length)info={...info,message:`${info.message} ${this.keptEditsMessage(keptEdits)}`};
    // One save-error toast at a time: a newer failure replaces the previous message instead of stacking.
    document.querySelectorAll('.toast[data-kind="save-error"]').forEach((toast)=>toast.remove());
    // FU-LOCK-IN-FLIGHT: an answer that arrives behind Microsoft's sign-in screen (locked, signed out, session ended) is never told
    // there in a message: it can quote what was typed and offers a Retry that does nothing while locked. That screen has its own note.
    if(hidden)return;
    const toast=this.view.toast(info.message,action);
    if(toast)toast.dataset.kind="save-error";
  }
  // PE-1 / PE-2: a failed save is tried again only once the server has answered a check (never blindly while it can't be reached).
  // After an UNCONFIRMED failure (sent, no answer) nothing is sent twice: changes carry their versions, so one the server already
  // made is refused and the latest copy is loaded; new records whose create got no answer are never sent again (the adapter drops
  // them) and the board is read again, which brings them if the server made them. auto: the app retries by itself after it came
  // back online (at most RETRY_AUTO_MAX times in a row; the Retry button stays).
  // The counter of automatic retries goes back to 0 only when a save is CONFIRMED (jarc-save "saved"), never when one starts.
  // Records, boards and workspaces whose create got no answer are never sent again by any retry (ResourceApiAdapter.uncertainIds).
  static RETRY_AUTO_MAX = 3;
  async retrySave({ auto = false } = {}){
    // One retry at a time: a second click while one is checking or on its way sends nothing more (it says so).
    if(this.busy||this.retrying||this.retrySending){ if(!auto&&!this.busy&&this.signedIn)this.view.toast("JARC is already retrying this change. Wait for it to finish."); return; }
    if(!this.signedIn)return; // nothing is retried while signed out or locked (PE-2 M3; PE-3: manual too)
    const storage=this.model.storage, pending=storage?.unconfirmed||null;
    this.retrying=true; this.saveFeedback();
    try{ await storage?.confirmReachable?.(); }
    catch{ this.retrying=false; this.saveFeedback(); if(!auto&&this.signedIn){ document.querySelectorAll('.toast[data-kind="save-error"]').forEach((t)=>t.remove()); const t=this.view.toast("JARC still can't reach the server. Your change is kept and is tried again once the connection is back.",false); if(t)t.dataset.kind="save-error"; } return; }
    this.retrying=false;
    // PE-3: Lock, Sign out or an ended session while the connection was being checked: nothing was sent, and nothing is sent now.
    if(this.busy||!this.signedIn||auto&&!this.model.failure){ this.saveFeedback(); return; }
    if(pending)this.unconfirmedRetryAt=Date.now();
    if(auto)this.autoRetries=(this.autoRetries||0)+1;
    // The automatic retry fires 2–60 s after the connection returns, whatever the person is doing: an open cell editor, field or
    // dialog is never redrawn under them (refreshWhenIdle draws once they leave it). A manual Retry is a click: drawn at once.
    // retrySending: this retry's save is on its way (Lock / Sign out say they don't cancel it; no second retry starts meanwhile).
    this.unsendableRetry=false; const moveTo=this.model.failure?.change?.op==="moveRecord"?this.model.failure.change.targetBoardId??null:null; const done=this.model.retryFailedSave({auto}); this.retrySending=done; Promise.resolve(done).finally(()=>{ if(this.retrySending===done)this.retrySending=null; }).catch(()=>{});
    if(auto)this.refreshWhenIdle(); else this.update();
    if(pending?.create){
      // A move JARC didn't send again: Review says to check both boards, so the board it was going to is read again too.
      if(!await done){ if(this.unsendableRetry&&this.signedIn){ this.reloadAfterUncertainCreate(pending); if(moveTo!=null)this.revalidateBoard(moveTo); } return; } // failed again: reported as usual (onRollback)
      if(!this.signedIn)return; // locked or signed out meanwhile: no notice on the sign-in screen (the board is read at sign-in)
      this.reloadAfterUncertainCreate(pending); if(moveTo!=null)this.revalidateBoard(moveTo);
      const what={board:"new board",workspace:"new workspace"}[pending.kind]||"new record";
      const where=pending.kind==="board"||pending.kind==="workspace"?"Your workspaces are being reloaded":"The board is being reloaded";
      const t=this.view.toast(`JARC couldn't confirm whether the ${what} was created, so it wasn't sent again. ${where}: check whether it's there before creating it again.`,false); if(t)t.dataset.kind="save-error";
    }
  }
  // A create that may have happened: the server's lists are read again through the live-update queue (they bring it if it exists).
  reloadAfterUncertainCreate(pending){
    if(pending.kind==="board"||pending.kind==="workspace"){ (this.remoteQueue||=[]).push({action:"workspace.updated",workspaceId:pending.workspaceId!=null?String(this.model.serverId?.(pending.workspaceId)??pending.workspaceId):null,boardId:null}); this.processRemote(); }
    else if(pending.boardId)this.revalidateBoard(pending.boardId);
  }
  // MINOR-1: a new record whose create got no answer (or any 5xx) is never sent again (ResourceApiAdapter.uncertainIds), so the
  // board lets go of it. What the person typed into it is kept here, IN MEMORY for this signed-in session only (never stored in the
  // browser or on the server; cleared when the session ends: stopReconnect). The save status then offers Review: copy the values,
  // check the board (read again from the server), or open a NEW record form filled with them, which the person saves themselves.
  // Nothing is ever created again by itself. Taken from the failed state (model.failure) when the save is rolled back.
  // Bounded by one full batch (ResourceApiAdapter.BATCH_LIMIT: the most records one request can leave unconfirmed) and by the text held
  // (a request is at most 10 MB). The oldest go first, and the message and Review say how many (unsavedDropped).
  static UNSAVED_MAX = 5000;
  static KEPT_TEXT_MAX = 20e6;
  static REVIEW_PAGE = 200; // how many entries Review draws at a time; Copy all takes every one
  // Drops the oldest entries over the limits, in place, and returns how many (the newest always stays). size: the text an entry holds.
  static trimKept(list,max,size){
    let over=Math.max(0,list.length-max), text=0;
    for(let i=list.length-1;i>=over;i--){ text+=size(list[i]); if(text>AppController.KEPT_TEXT_MAX&&i<list.length-1){ over=i+1; break; } }
    if(over)list.splice(0,over);
    return over;
  }
  keepUnsavedCreates(){
    if(!this.signedIn)return false; // a rollback arriving after the gate / Lock / Sign out never brings back what stopReconnect cleared
    const pending=this.model.storage?.unconfirmed, ids=this.model.storage?.adapter?.uncertainIds, text=this.model.failure?.text;
    if(!pending?.create||pending.kind!=="record"||!ids?.size||!text)return false;
    let data; try{ ({data}=JSON.parse(text)); }catch{ return false; }
    const list=(this.unsavedCreates||=[]), have=new Set(list.map((x)=>x.id)), skip=new Set(["connect","mirror","files","formula"]);
    let added=0;
    for(const w of data?.workspaces||[])for(const b of w.boards||[])for(const r of b.records||[]){
      const id=String(r.id); if(!ids.has(id)||have.has(id))continue;
      const prefill={}, lines=[];
      for(const c of b.columns||[]){
        const v=r[c.key]; if(skip.has(c.type)||v==null||v===""||v===false||(Array.isArray(v)&&!v.length))continue;
        prefill[c.key]=v; lines.push({label:c.label||c.key,value:Array.isArray(v)?v.join(", "):String(v)});
      }
      const omitted=this.model.constructor.omittedLabels?.(b.columns,r)||[];
      list.push({id,boardId:b.id,workspaceId:w.id,boardName:b.name||"",prefill,lines,...(omitted.length?{omitted}:{}),at:Date.now()}); have.add(id); added++;
    }
    const over=AppController.trimKept(list,AppController.UNSAVED_MAX,(x)=>x.lines.reduce((n,l)=>n+l.value.length+l.label.length,0));
    this.unsavedDropped=(this.unsavedDropped||0)+over; this.unsavedNow={added,dropped:over}; // onRollback's message
    if(added)this.saveFeedback();
    return added>0;
  }
  unsavedLimitText(dropped){ return dropped?` Not all are kept: JARC keeps up to ${AppController.UNSAVED_MAX.toLocaleString("en-US")} new records (less when they hold a lot of text), so the values of ${dropped.toLocaleString("en-US")} older ${dropped===1?"one were":"ones were"} dropped. Check the board for ${dropped===1?"it":"them"}.`:""; }
  dropUnsaved(id){ this.unsavedCreates=(this.unsavedCreates||[]).filter((x)=>x.id!==String(id)); if(!this.unsavedCreates.length)this.unsavedDropped=0; this.saveFeedback(); }
  // The Review dialog: new records JARC couldn't confirm (MINOR-1) and cell values that weren't saved (O-1 / O-3, keptEdits).
  // Opening it ends the "conflict" save status (the person has seen it); the values stay until Forget, Lock or Sign out.
  showUnsavedCreates(limit=AppController.REVIEW_PAGE){
    const list=this.unsavedCreates||[], edits=this.keptEdits||[], v=this.view;
    if(edits.length&&this.keptConflict){ this.keptConflict=false; this.saveFeedback(); }
    if(!list.length&&!edits.length){ v.closeOverlay(); this.saveFeedback(); return; }
    const button=(action,id,label,kind="secondary")=>`<button type="button" class="button ${kind} small" data-action="${action}" data-id="${v.attr(id)}">${label}</button>`;
    // A long list is drawn in parts and says so; Copy all takes every record kept, also those not drawn yet.
    const n=(x)=>x.toLocaleString("en-US"), omitted=(x)=>x.omitted?.length?`<p class="kept-edit-why">Not kept here: ${v.escape(x.omitted.join(", "))}. Add ${x.omitted.length===1?"it":"them"} again on the record.</p>`:"";
    const more=(all,kind)=>all.length>limit?`<p class="modal-intro">Showing ${n(limit)} of ${n(all.length)}.</p><div class="modal-actions">${button(`${kind}-more`,limit+AppController.REVIEW_PAGE,"Show more")}</div>`:"";
    const newEdits=edits.filter((x)=>x.newRecord).length;
    // M2 (PE-1): values from a save JARC couldn't confirm may be on the server: never called "not saved".
    const unsure=edits.length?this.keptUnconfirmed():"", dropped=this.keptDropped||0;
    const ops=this.keptOperations();
    const editsTitle=ops?(unsure?"Changes JARC didn't save or couldn't confirm":"Changes JARC didn't save"):unsure==="all"?"Values JARC couldn't confirm":unsure?"Values JARC didn't save or couldn't confirm":"Values JARC didn't save";
    const editsIntro=ops?`JARC ${unsure?"didn't save these changes, or couldn't confirm whether they were saved (check the board). It":"didn't save these changes and"} doesn't send them again by itself. They are listed in this tab until you lock or sign out. ${edits.every((x)=>x.operation)?"Follow the steps":"Copy a value to use it again, or follow the steps"} to do a change again.${dropped?` JARC keeps the latest ${AppController.KEPT_EDITS_MAX}: ${dropped} older ${dropped===1?"one was":"ones were"} dropped.`:""}`:`${unsure==="all"?"JARC couldn't confirm whether these values were saved — check the board. It":unsure?"JARC didn't save these values, or couldn't confirm whether they were saved (check the board). It":"JARC didn't save these values and"} doesn't send them again by itself: a colleague's version (or a newer save) is shown on the board. What you typed is kept in this tab until you lock or sign out. Copy a value to use it again.${dropped?` JARC keeps the latest ${AppController.KEPT_EDITS_MAX} values: ${dropped} older ${dropped===1?"one was":"ones were"} dropped.`:""}`;
    const opHtml=(x)=>`<section class="kept-edit" data-kept-id="${v.attr(x.id)}"><h3>${v.escape(x.recordName)} · ${v.escape(x.label)}</h3><dl><dt>${x.unconfirmed?"Not confirmed":"Not done"}</dt><dd>${v.escape(x.yours)}</dd><dt>${x.deleted?"Now":"To do it"}</dt><dd>${v.escape(x.redo)}</dd><dt>Board</dt><dd>${v.escape(x.boardName||"Board")}</dd></dl><p class="kept-edit-why">${v.escape(this.keptEditReason(x))}</p><div class="modal-actions">${button("kept-edit-forget",x.id,"Forget")}</div></section>`;
    const newDropped=this.keptNewDropped||0, editsHtml=(newDropped?`<p class="modal-intro">${v.escape(this.keptNewLimitText(newDropped).trim())}</p>`:"")+edits.slice(0,limit).map((x)=>x.operation?opHtml(x):`<section class="kept-edit" data-kept-id="${v.attr(x.id)}"><h3>${v.escape(x.recordName||"Untitled")} · ${v.escape(x.label)}</h3><dl><dt>Your value</dt><dd>${v.escape(x.yours||"(empty)")}</dd><dt>Now</dt><dd>${x.deleted?"Deleted by someone else":x.newRecord?(x.boardGone?"The board isn't available any more":"Not on the board"):x.now===null?"Not shown in this tab":v.escape(x.now||"(empty)")}</dd><dt>Board</dt><dd>${v.escape(x.boardName||"Board")}</dd></dl><p class="kept-edit-why">${v.escape(this.keptEditReason(x))}</p>${omitted(x)}<div class="modal-actions">${button("kept-edit-forget",x.id,"Forget")}${button("kept-edit-copy",x.id,"Copy your value","primary")}</div></section>`).join("")+more(edits,"kept-edit")+(edits.length>1?`<div class="modal-actions">${newEdits>1?button("kept-edit-copy-all","",`Copy all ${n(newEdits)} new records`):""}${button("kept-edit-forget-all","",ops?"Forget all":"Forget all values")}</div>`:"");
    if(!list.length){ v.overlay(`<div class="modal small-modal unsaved-creates kept-edits" aria-label="${editsTitle}"><div class="modal-head"><h2>${editsTitle}</h2>${v.closeButton()}</div><p class="modal-intro">${editsIntro}</p>${editsHtml}</div>`); return; }
    v.overlay(`<div class="modal small-modal unsaved-creates" aria-label="New records JARC couldn't confirm"><div class="modal-head"><h2>New records JARC couldn't confirm</h2>${v.closeButton()}</div><p class="modal-intro">The server didn't confirm these, so JARC didn't send them again: they may or may not have been created. What you typed is kept in this tab until you lock or sign out. Check the board first; if a record isn't there, create it again from these values.${v.escape(this.unsavedLimitText(this.unsavedDropped))}</p>${list.slice(0,limit).map((x)=>`<section class="unsaved-create" data-unsaved-id="${v.attr(x.id)}"><h3>${v.escape(x.boardName||"Board")}</h3><dl>${x.lines.map((l)=>`<dt>${v.escape(l.label)}</dt><dd>${v.escape(l.value)}</dd>`).join("")}</dl>${omitted(x)}<div class="modal-actions">${button("unsaved-forget",x.id,"Forget")}${button("unsaved-copy",x.id,"Copy values")}${button("unsaved-check",x.id,"Check board")}${button("unsaved-create",x.id,"Create again…","primary")}</div></section>`).join("")}${more(list,"unsaved")}${list.length>1?`<div class="modal-actions">${button("unsaved-copy-all","",`Copy all ${n(list.length)} records`)}${button("unsaved-forget-all","","Forget all records")}</div>`:""}${edits.length?`<h3 class="kept-edits-title">${editsTitle}</h3><p class="modal-intro">${editsIntro}</p>${editsHtml}`:""}</div>`);
  }
  // O-1 / O-3: typed cell values that are no longer pending and weren't saved (BoardModel.keptCellsOf). Like unsavedCreates: IN
  // MEMORY for this signed-in session only (never stored in the browser or on the server), capped, cleared when the session ends
  // (stopReconnect), offered through the save status → Review (Copy, Forget) and never applied by themselves. A newer copy of the
  // same cell replaces the older one. keptConflict: one of them came from a colleague's change (the "conflict" save status) until
  // the person opens Review or forgets them.
  // The cap keeps a large failed paste from filling memory; the oldest go first, and the person is told (keptDropped: the
  // message and Review say how many).
  static KEPT_EDITS_MAX = 200;
  keepEdits(entries){
    if(!this.signedIn||!Array.isArray(entries)||!entries.length)return [];
    const fresh=new Map(); for(const e of entries){ fresh.delete(e.id); fresh.set(e.id,{...e,at:Date.now()}); }
    const all=(this.keptEdits||[]).filter((x)=>!fresh.has(x.id)).concat([...fresh.values()]);
    // Whole new records have the limit of a full batch (as unsavedCreates), so they never push out, nor are cut to, the latest values.
    const records=all.filter((x)=>x.newRecord), values=all.filter((x)=>!x.newRecord), size=(x)=>String(x.yours||"").length;
    const newOver=AppController.trimKept(records,AppController.UNSAVED_MAX,size), over=AppController.trimKept(values,AppController.KEPT_EDITS_MAX,size), stay=new Set([...records,...values]);
    this.keptEdits=all.filter((x)=>stay.has(x));
    this.keptDroppedNow=over; this.keptDropped=(this.keptDropped||0)+over; this.keptNewDroppedNow=newOver; this.keptNewDropped=(this.keptNewDropped||0)+newOver;
    if(entries.some((e)=>e.conflict))this.keptConflict=true;
    this.saveFeedback();
    return entries;
  }
  // Values that stopped being pending outside a rollback (a newer save succeeded, Undo, a colleague's live update): kept, the
  // pending marks go, and the person is told once.
  onKeptEdits(detail){
    const added=this.keepEdits(detail?.entries);
    if(this.busy&&this.ready)(this.keptWhileBusy||=[]).push(...added); // said when the dialog's work ends (drawMissedRollback)
    if(!added.length||!this.ready||this.busy)return;
    this.syncPendingMarks();
    document.querySelectorAll('.toast[data-kind="save-error"]').forEach((t)=>t.remove());
    const t=this.view.toast(this.keptEditsMessage(added),this.keptReviewAction(added)); if(t)t.dataset.kind="save-error";
  }
  keptNewLimitText(dropped){ return dropped?` Not all new records are kept: JARC keeps up to ${AppController.UNSAVED_MAX.toLocaleString("en-US")} (less when they hold a lot of text), so ${dropped.toLocaleString("en-US")} older ${dropped===1?"one was":"ones were"} dropped.`:""; }
  keptOperations(entries=this.keptEdits){ return (entries||[]).some((x)=>x.operation); }
  keptReviewAction(entries){ return {label:this.keptOperations(entries)?"Review":entries.length===1?"Review your value":"Review your values",onClick:()=>this.showUnsavedCreates()}; }
  // One message for values just kept. A conflict never says "wasn't saved": nothing of the colleague's was lost and their version shows.
  // M2 (PE-1): an entry from a save JARC couldn't confirm (unconfirmed) may be on the server, so it is never called "not saved".
  keptEditsMessage(entries){
    const ops=this.keptOperations(entries), cells=entries.filter((x)=>!x.operation), n=entries.length, one=n===1, e=cells[0]||entries[0], q=(x)=>`“${AppView.clip(x.yours,80)||"empty"}”`;
    const unsureAll=entries.every((x)=>x.unconfirmed), unsure=entries.some((x)=>x.unconfirmed), dropped=this.keptDroppedNow||0; this.keptDroppedNow=0;
    const tail=(dropped?` JARC keeps the latest ${AppController.KEPT_EDITS_MAX} values: ${dropped} older ${dropped===1?"one was":"ones were"} dropped.`:"")+this.keptNewLimitText(this.keptNewDroppedNow); this.keptNewDroppedNow=0;
    if(entries.some((x)=>x.conflict)){
      const theirs=cells.filter((x)=>!x.newRecord), all=theirs.every((x)=>x.deleted), some=theirs.some((x)=>x.deleted), live=entries.some((x)=>x.reason==="live");
      const records=new Set(theirs.map((x)=>`${x.boardId}|${x.recordId}`)).size;
      const did=all?"deleted":some?"changed or deleted":"changed", what=records===1?theirs[0].recordName||"this record":"one or more of these records";
      return `Conflict: someone else ${did} ${what} ${live?"while your change was waiting to be saved":"first"}${all?"":", so JARC shows their version"}.${unsure?" JARC couldn't confirm whether your change was saved — check the board.":""} ${one?`Your value for ${e.label} (${q(e)}) is`:`Your ${n} ${unsure?"":"unsaved "}${ops?"changes":"values"} are`} kept in this tab until you lock or sign out.${tail}`;
    }
    if(one&&ops)return (e.unconfirmed?`JARC couldn't confirm whether “${e.label}” for ${e.recordName} was done — check the board before doing it again.`:`“${e.label}” for ${e.recordName} wasn't done.`)+` It is no longer waiting for Retry, and JARC won't do it by itself. Review shows how to do it; it is listed in this tab until you lock or sign out.${tail}`;
    if(unsureAll)return (one?`JARC couldn't confirm whether your earlier change to ${e.label} on ${e.recordName} (${q(e)}) was saved — check the board. It is no longer waiting for Retry and is kept in this tab until you lock or sign out.`:`JARC couldn't confirm whether ${n} earlier changes were saved — check the board. They are no longer waiting for Retry and are kept in this tab until you lock or sign out.`)+tail;
    if(unsure)return `${n} earlier changes weren't saved, or JARC couldn't confirm whether they were saved — check the board. They are no longer waiting for Retry and are kept in this tab until you lock or sign out.${tail}`;
    if(entries.every((x)=>x.newRecord))return (one?`Your new record ${e.recordName} wasn't saved and is no longer waiting for Retry. What you filled in is`:`${n} new records weren't saved and are no longer waiting for Retry. What you filled in is`)+` kept in this tab until you lock or sign out.${tail}`;
    return (one?`Your earlier change to ${e.label} on ${e.recordName} (${q(e)}) wasn't saved and is no longer waiting for Retry. It is kept in this tab until you lock or sign out.`:`${n} earlier changes weren't saved and are no longer waiting for Retry. They are kept in this tab until you lock or sign out.`)+tail;
  }
  // "" | "some" | "all": how many kept values come from a save JARC couldn't confirm.
  keptUnconfirmed(){ const list=this.keptEdits||[], n=list.filter((x)=>x.unconfirmed).length; return !n?"":n===list.length?"all":"some"; }
  keptEditReason(x){
    const unsure=x.unconfirmed?"JARC couldn't confirm whether this was saved — check the board. ":"";
    if(x.newRecord&&x.boardGone)return "The board was deleted or is no longer shared with you, so this record can't be created there.";
    if(x.newRecord&&x.reason==="queued")return "A change made just before it was refused, so this new record was never sent.";
    if(x.newRecord&&x.reason==="dropped")return "The board, or another record in the same save, had been changed or deleted, so JARC loaded the latest version and this new record is no longer waiting for Retry.";
    if(x.newRecord&&x.reason==="live")return "JARC loaded the board again from the server while this new record was waiting, so Retry no longer has it.";
    if(x.reason==="unsendable")return x.unconfirmed?"JARC couldn't confirm whether this was saved, and sending it again could lose or double a record, so it wasn't sent again.":"JARC couldn't send these changes together, so Retry no longer has them.";
    if(x.reason==="queued")return "A change made just before it was refused, so this was never sent.";
    if(x.reason==="live"&&!x.conflict)return unsure+"JARC loaded the board again from the server while this was waiting, so Retry no longer has it.";
    if(x.conflict)return unsure+(x.deleted?(x.unconfirmed?"Someone else deleted this record.":"Someone else deleted this record before your change was saved."):(x.unconfirmed?"Someone else changed this record, so their version is shown.":"Someone else changed this record before your change was saved, so their version is shown."));
    return unsure+({live:"Someone else changed the same record or board while this was waiting for Retry, so JARC shows their version.",undo:"Undo saved an earlier state while this change was waiting for Retry.",redo:"Redo saved another state while this change was waiting for Retry.",replaced:"Another change failed after it, and Retry only sends the latest attempt.",dropped:"Someone else changed another record in the same save, so JARC loaded the latest version and this change is no longer waiting for Retry."}[x.reason]||"A newer change was saved while this one was waiting for Retry.");
  }
  omittedText(x){ return x.omitted?.length?`\n(Not copied: ${x.omitted.join(", ")})`:""; }
  keptEditAction(action,id){
    if(action==="kept-edit-more"){ this.showUnsavedCreates(Number(id)||undefined); return; }
    if(action==="kept-edit-copy-all"){ const all=(this.keptEdits||[]).filter((x)=>x.newRecord); this.copyText(all.map((x)=>`${x.boardName||"Board"}\n${x.yours}${this.omittedText(x)}`).join("\n\n"),`${all.length.toLocaleString("en-US")} new records`); return; }
    if(action==="kept-edit-forget-all"){ this.keptEdits=[]; this.keptConflict=false; this.keptDropped=0; this.keptNewDropped=0; this.saveFeedback(); this.showUnsavedCreates(); return; }
    const entry=(this.keptEdits||[]).find((x)=>x.id===String(id)); if(!entry){ this.showUnsavedCreates(); return; }
    if(action==="kept-edit-copy"){ this.copyText(entry.yours,"Your value"); return; }
    if(action==="kept-edit-forget"){ this.keptEdits=this.keptEdits.filter((x)=>x!==entry); if(!this.keptEdits.length){ this.keptConflict=false; this.keptDropped=0; this.keptNewDropped=0; } this.saveFeedback(); this.showUnsavedCreates(); }
  }
  // O-1: the pending marks follow model.failure without a full redraw (a newer save, a live update, a Retry).
  syncPendingMarks(){
    for(const td of this.root.querySelectorAll("td.cell-pending")){
      const id=td.closest("tr")?.dataset.recordContext;
      if(id!=null&&this.model.pendingMark?.(this.model.idOf(id),td.dataset.columnKey))continue;
      td.classList.remove("cell-pending","is-failed","is-unconfirmed"); td.querySelector(".cell-pending-mark")?.remove(); td.querySelector(".cell-display")?.removeAttribute("aria-describedby");
    }
  }
  unsavedAction(action,id){
    const text=(x)=>`${x.boardName}\n${x.lines.map((l)=>`${l.label}: ${l.value}`).join("\n")}${this.omittedText(x)}`;
    if(action==="unsaved-more"){ this.showUnsavedCreates(Number(id)||undefined); return; }
    if(action==="unsaved-copy-all"){ const all=this.unsavedCreates||[]; this.copyText(all.map(text).join("\n\n"),`${all.length.toLocaleString("en-US")} records`); return; }
    if(action==="unsaved-forget-all"){ this.unsavedCreates=[]; this.unsavedDropped=0; this.saveFeedback(); this.showUnsavedCreates(); return; }
    const entry=(this.unsavedCreates||[]).find((x)=>x.id===String(id)); if(!entry){ this.showUnsavedCreates(); return; }
    if(action==="unsaved-copy"){ this.copyText(text(entry),"Values"); return; }
    if(action==="unsaved-forget"){ this.dropUnsaved(id); this.showUnsavedCreates(); return; }
    const board=this.model.workspaces.flatMap((w)=>w.boards||[]).find((b)=>String(b.id)===String(entry.boardId));
    if(!board){ this.view.toast("That board isn't available any more. Copy the values to keep them."); return; }
    this.view.closeOverlay(); this.model.openBoard(board.id,entry.workspaceId); this.update();
    if(action==="unsaved-check"){ this.revalidateBoard(board.id); this.view.toast(`${board.name} is being read again from the server. Look for the record before creating it again.`); return; }
    if(action!=="unsaved-create")return;
    // A NEW record (no id): the person reviews the filled form and saves it themselves; the kept values go once it is saved.
    this.view.showRecordForm(this.model,null,{prefill:entry.prefill});
    const form=document.querySelector('#overlay-root form[data-action="record-form"]'); if(form)form.dataset.unsaved=entry.id;
  }
  // PE-2 (M3): the connectivity checks run only while someone is signed in and the app isn't locked (StorageService.checkAllowed),
  // and pause while the tab is hidden. stopReconnect() stops them now (sign-out, lock, session ended: AppController.stopBackground);
  // resumeReconnect() starts them again if the app is still offline (back from the sign-in screen).
  // MINOR-1: the session ended (stopBackground: sign-in gate, idle lock, Lock, Sign out): the kept values of unconfirmed new records go too.
  // O-1 / O-3: the kept cell values (keptEdits) go the same way.
  // So do the messages that name a record or quote what was typed: they are shown outside the app's own area, which the sign-in screen replaces.
  stopReconnect(){ this.model.storage?.stopChecks?.(); this.model.forgetParsedStates?.(); if(this.unsavedCreates?.length||this.keptEdits?.length){ this.unsavedCreates=[]; this.keptEdits=[]; this.keptConflict=false; this.keptDropped=0; this.keptNewDropped=0; this.unsavedDropped=0; this.saveFeedback(); }
    if(typeof document!=="undefined")document.querySelectorAll?.('.toast[data-kind="save-error"]').forEach((t)=>t.remove()); }
  resumeReconnect(){ this.model.storage?.resumeChecks?.(); }
  // PE-2: back online (a check or another request succeeded): a save that failed because the server couldn't be reached is tried
  // again by itself, with the same safeguards as Retry. A refused save (validation, permission, conflict) is never retried by itself.
  afterReconnect(){
    if(!this.ready||this.busy||this.retrying||this.retrySending||!this.signedIn)return;
    // A structural change left unconfirmed while the server couldn't be checked (checkUnconfirmed): the board is read again now.
    const pending=this.model.storage?.unconfirmed;
    if(pending&&!this.model.failure&&!this.model.pendingSaves){ this.model.storage.unconfirmed=null; this.reloadAfterUncertainCreate(pending); return; }
    if(this.model.saveState!=="error"||!this.model.failure)return;
    // m7: a create (record, board, workspace, column) that got no answer or any 5xx may have been saved: never retried by itself.
    // The server's copy is read again instead (once per failure); the manual Retry stays (it never re-sends such a create).
    if(pending?.noAuto){ if(this.noAutoReconciled!==pending){ this.noAutoReconciled=pending; this.reloadAfterUncertainCreate(pending); } return; }
    const code=this.model.failure.code||this.model.saveError;
    if(![StorageError.CODES.OFFLINE,StorageError.CODES.SERVICE_UNAVAILABLE].includes(code))return;
    if((this.autoRetries||0)>=AppController.RETRY_AUTO_MAX)return;
    this.retrySave({auto:true});
  }
  moveRefusalMessage(detail){
    const C=StorageError.CODES,why=detail?.details?.reason,label=(key)=>this.model.board?.columns.find((c)=>c.key===key)?.label||key;
    if(detail.code===C.FORBIDDEN)return "The records weren't moved: they hold links you can't open, or you can't add records on that board.";
    if(detail.code!==C.VALIDATION_ERROR)return "";
    if(why==="move-columns"){const cols=Array.isArray(detail.details?.columns)?detail.details.columns.map(label):[];return `The records weren't moved: the other board needs matching column${cols.length===1?"":"s"}${cols.length?`: ${cols.join(", ")}`:""}.`;}
    if(why==="move-relation-mismatch")return `The records weren't moved: "${label(detail.details?.column)}" links a different board there.`;
    if(why==="move-files")return "The records weren't moved: records with files can't move between boards yet.";
    if(why==="move-comments")return "The records weren't moved: records with updates can't move between boards yet.";
    if(why==="move-archived")return detail.details?.archived==="workspace"?"The records weren't moved: the other board is in an archived workspace.":"The records weren't moved: the other board is archived.";
    return "The records weren't moved: the other board can't take them as they are.";
  }
  // Pessimistic operation: the button shows progress and ignores repeat clicks; the screen updates only after the save
  // succeeds. On failure the model has rolled back, the dialog stays open with the reason, and clicking again retries.
  // perform() may return false for "nothing to do" and may throw a validation error.
  // Destructive/structural actions: the change is saved first and applied only after storage accepts it
  // (model.applyAfterSave), so a failure leaves the data and the open dialog exactly as they were.
  async runBusy(button,perform,onSuccess){
    // conversionContext: set just before by a column type change ({column, target} labels for a refusal dialog).
    // validationHint: a type-specific message for a refused link / email / phone value (record form).
    const context=this.conversionContext, hint=this.validationHint; this.conversionContext=null; this.validationHint="";
    if(this.busy)return false;
    this.busy=true; this.rolledWhileBusy=false; this.keptWhileBusy=[]; this.view.clearDialogError(); this.view.setBusy(button,true);
    let ok=false,skipped=false,message="",refusal=null,unknown=null;
    const startedAt=Date.now();
    try{ const outcome=await this.model.applyAfterSave(perform); ok=outcome.ok; skipped=outcome.skipped&&!outcome.ok;
      // PE-1: THIS change was sent and never answered. Not a CANCELLED one (never sent: an earlier save had failed), nor an older
      // unconfirmed save's leftover. An earlier failed edit still waiting for Retry doesn't matter: this change was sent on its own.
      const u=this.model.storage?.unconfirmed;
      if(!ok&&!skipped&&u&&u.at>=startedAt&&outcome.code!==StorageError.CODES.CANCELLED)unknown=u;
      if(!ok){ message=StorageError.describe(outcome.code).message;
        if(outcome.code===StorageError.CODES.CONVERSION_REFUSED)refusal=outcome.details||StorageError.conversionDetails(null);
        else if(outcome.code===StorageError.CODES.VALIDATION_ERROR)message=this.valueRefusalMessage(outcome.details)||hint||message; } }
    catch(error){ message=error?.message||StorageError.describe(StorageError.CODES.INTERNAL_ERROR).message; }
    this.busy=false; this.view.setBusy(button,false);
    if(ok){ onSuccess(); return true; }
    if(skipped)return false;
    // The server refused a column conversion: the refusal dialog (counts by reason, masked examples, no convert button).
    // The values changed after the dry run (PREVIEW_STALE): nothing changed; Try again runs a fresh check.
    if(refusal?.reason==="preview_stale"&&context?.key){ this.view.showConversionCheckFailed({column:context.column,target:context.target,text:"The column changed since you checked. Review again.",key:context.key,type:context.type}); this.drawMissedRollback(); this.saveFeedback(); return false; }
    if(refusal){ this.view.showConversionRefused({column:context?.column||"",target:context?.target||"",details:refusal}); this.drawMissedRollback(); this.saveFeedback(); return false; }
    if(unknown){ await this.checkUnconfirmed(button,unknown); return false; }
    this.view.showDialogError(`${message} Nothing was changed.`); this.drawMissedRollback();
    this.saveFeedback(); return false;
  }
  // A change went back while a dialog was busy: the board still showed it. Drawn again now, without closing the dialog.
  // The message says what became of it: it waits for Retry, or the server's latest copy replaced it and Review has it.
  static NOT_SENT = "Your last change wasn't sent, because the change before it wasn't saved.";
  drawMissedRollback(){
    const kept=this.keptWhileBusy||[], rolled=this.rolledWhileBusy; this.keptWhileBusy=[]; this.rolledWhileBusy=false; if(!rolled)return;
    this.refreshBoard();
    const waits=this.model.failure?.code===StorageError.CODES.CANCELLED; if(!waits&&!kept.length)return;
    document.querySelectorAll('.toast[data-kind="save-error"]').forEach((t)=>t.remove());
    const t=this.view.toast([waits?`${AppController.NOT_SENT} Use Retry to send it.`:"",kept.length?this.keptEditsMessage(kept):""].filter(Boolean).join(" "),waits?{label:"Retry",onClick:()=>this.retrySave()}:this.keptReviewAction(kept)); if(t)t.dataset.kind="save-error";
  }
  // PE-1: a structural change (add column, create board…) was sent but never answered: the server may have made it. Never "Nothing
  // was changed". The dialog stays busy (no second attempt) while the server is checked and the board read again, the way a live
  // update reads it, so a change the server made shows up; then the person decides. A later attempt carries the old board version
  // unless the board was read again, so the server refuses a duplicate column change (409).
  async checkUnconfirmed(button,pending){
    const storage=this.model.storage;
    this.view.showDialogError("JARC couldn't confirm whether this was saved — the server didn't answer in time. Checking the server…");
    this.busy=true; this.view.setBusy(button,true); this.saveFeedback();
    let text;
    try{
      if(this.model.failure||this.model.pendingSaves>0){
        // Another save is pending: reading the board now could undo it in this tab, so only the connection is checked and the
        // board is read through the live-update queue once nothing is being saved.
        await storage.confirmReachable(); if(storage.unconfirmed===pending)storage.unconfirmed=null;
        if(pending.boardId)this.revalidateBoard(pending.boardId);
      } else {
        const out=await storage.reconcileUnconfirmed();
        if(out?.reconcile&&this.model.applyRemote(out.reconcile)){
          const boardId=this.model.board?.id, sid=boardId&&String(this.model.serverId?.(boardId)??boardId);
          if(sid&&[...(out.summary?.boards||[]),...(out.summary?.boardConfig||[])].some((id)=>String(id)===sid))this.model.afterBoardReload?.(boardId); else this.model.scheduleViewCount?.();
          this.refreshWhenIdle();
        }
      }
      text="JARC couldn't confirm whether this was saved, so it read the board again from the server. Check whether your change is already there before trying again.";
    }catch{
      text="JARC couldn't confirm whether this was saved, and can't reach the server to check. Your change may already be saved: check the board once the connection is back before trying again.";
    }
    this.busy=false; this.view.setBusy(button,false);
    this.view.showDialogError(text); this.drawMissedRollback();
    this.saveFeedback();
  }

  // ---- Table interaction (Stage 4). Cell edits patch one cell; row inserts refresh only the board view.
  cellButton(id,field){return this.root.querySelector(`tr[data-record-context="${CSS.escape(String(id))}"] [data-action="cell-open"][data-field="${CSS.escape(field)}"]`);}
  // Linked names / mirror values arrived: redraw just the Connect and Mirror cells of the rows on screen (a table). Other
  // layouts are redrawn as before.
  patchRelationCells(boardId){
    const model=this.model;if(!model.board||String(model.board.id)!==String(boardId)||model.screen!=="board")return;
    const cols=model.board.columns.filter((c)=>(c.type==="connect"||c.type==="mirror")&&model.columnShown(c));if(!cols.length)return;
    const trs=[...this.root.querySelectorAll("tr[data-record-context]")];
    if(!trs.length){model.statusChanged?.();return;}
    const byId=new Map(model.rows.map((r)=>[String(r.id),r]));
    for(const tr of trs){const row=byId.get(tr.dataset.recordContext);if(!row)continue;for(const c of cols){const td=tr.querySelector(`td[data-column-key="${CSS.escape(c.key)}"]`);if(td)td.outerHTML=this.view.cell(row,c,model);}}
  }
  patchCell(id,field,focus=false){
    const row=this.model.rows.find((r)=>r.id===this.model.idOf(id)), column=this.model.board.columns.find((c)=>c.key===field);
    const td=this.root.querySelector(`tr[data-record-context="${CSS.escape(String(id))}"] td[data-column-key="${CSS.escape(field)}"]`);
    if(!row||!column||!td)return;
    td.outerHTML=this.view.cell(row,column,this.model); this.saveFeedback();
    this.view.play(this.root.querySelector(`tr[data-record-context="${CSS.escape(String(id))}"] td[data-column-key="${CSS.escape(field)}"]`),"just-changed");
    this.reapplyFlashes();
    if(focus)this.cellButton(id,field)?.focus();
  }
  refreshBoard(){
    const region=this.root.querySelector(".board-view-region"); if(!region||this.model.screen!=="board"){this.update();return;}
    const focus=this.focusedControl(), scroll=this.scrollState();
    const wasBusy=Boolean(region.querySelector('[aria-busy="true"]'));
    region.innerHTML=this.view.boardView(this.model);
    const busy=Boolean(region.querySelector('[aria-busy="true"]'));
    if(wasBusy&&!busy)this.view.play(region,"content-ready"); // records finished loading: fade them in
    if(this.view.motionKeys)this.view.motionKeys.busy=busy;
    this.refocus(focus); this.restoreScroll(scroll); this.trackRows(); this.view.fitBoard(); this.reapplyFlashes();
    const active=this.model.rows.filter((r)=>!r.archived).length, count=this.root.querySelector(".board-nav.selected .nav-count");
    if(count)count.textContent=active;
    this.root.querySelector('.board-actions [data-action="export"]')?.toggleAttribute("disabled",!this.model.rows.length);
    this.saveFeedback();
  }
  // ---- Files columns. Uploads run one request per file (XMLHttpRequest, for progress) and never touch the record, so
  // they can't overwrite anyone's edits. Each upload carries a key: retrying after a lost connection returns the
  // first result instead of storing the file twice. Colleagues' uploads and removals arrive as live events.
  static FILE_TYPES = Object.freeze({ pdf: "application/pdf", jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp" });
  fileTypeOf(file){const byType=Object.values(AppController.FILE_TYPES).includes(file.type)?file.type:"";const ext=String(file.name||"").split(".").pop().toLowerCase();return byType||(file.type&&!/octet-stream/.test(file.type)?"":AppController.FILE_TYPES[ext]||"");}
  filesPanelName(id,field){return `files-${this.model.serverId(id)}-${field}`;}
  filesCellKey(id,field){return `${this.model.serverId(id)}:${field}`;}
  filesState(id,field){return {uploads:this.uploads.get(this.filesCellKey(id,field))||[],confirm:this.filesConfirm?.cell===this.filesCellKey(id,field)?this.filesConfirm.id:null,notice:this.filesNotice?.cell===this.filesCellKey(id,field)?this.filesNotice.text:"",fresh:this.freshFiles};}
  openFiles(id,field){
    const row=this.model.rows.find((r)=>r.id===this.model.idOf(id)), column=this.model.board.columns.find((c)=>c.key===field);
    if(!row||!column)return;
    this.filesConfirm=null; this.filesOpen={id,field};
    return this.togglePanel(this.filesPanelName(id,field),()=>this.view.showFilesPanel(this.model,row,column,this.filesState(id,field)));
  }
  // Re-draws the panel if it is open for this cell (keeps it open), and the cell itself.
  refreshFiles(id,field,{open=false,focus=null}={}){
    const row=this.model.rows.find((r)=>String(this.model.serverId(r.id))===String(this.model.serverId(id))), column=this.model.board?.columns.find((c)=>c.key===field);
    if(!row||!column)return;
    this.patchCell(row.id,field,false);
    const root=document.querySelector("#overlay-root"), name=this.filesPanelName(id,field);
    if(root?.dataset.open===name||open){
      // Re-drawn in place: keep the panel where it was (the button that was clicked no longer exists to anchor it).
      const previous=document.querySelector(".files-popover"), place=previous?{left:previous.style.left,top:previous.style.top,right:previous.style.right}:null;
      if(!place)this.lastTrigger=this.cellButton(row.id,field)||this.lastTrigger;
      this.view.showFilesPanel(this.model,row,column,this.filesState(id,field));this.markPanel(name);
      const panel=document.querySelector(".files-popover");if(place&&panel)Object.assign(panel.style,place);
      if(focus)document.querySelector(`.files-popover ${focus}`)?.focus();
    }
  }
  addFiles(id,field,files){
    const column=this.model.board?.columns.find((c)=>c.key===field);
    if(!column||column.type!=="files"||!files.length)return;
    if(!this.model.filesAvailable()){this.view.toast("Files are stored on the JARC server. Sign in with Microsoft to add them.");return;}
    if(!this.model.storage.adapter.isSavedRecord(id)){this.view.toast("This record is still being saved. Add files in a moment.");return;}
    const cell=this.filesCellKey(id,field), list=this.uploads.get(cell)||[];
    let count=this.model.attachmentsFor(id,field).length+list.filter((u)=>u.state==="uploading").length;
    for(const file of files){
      const type=this.fileTypeOf(file);
      let error="";
      if(!type)error="Only PDF, JPEG, PNG and WebP files can be added.";
      else if(file.size>10*1024*1024)error=`Larger than 10 MB (${this.view.fileSize(file.size)}).`;
      else if(!file.size)error="This file is empty.";
      else if(count>=20)error="A cell can hold at most 20 files.";
      const random=()=>Array.from(crypto.getRandomValues(new Uint8Array(12)),(b)=>b.toString(16).padStart(2,"0")).join("");
      const same=(name,size)=>name===(file.name||"file")&&Number(size)===file.size;
      const duplicate=!error&&(this.model.attachmentsFor(id,field).some((a)=>same(a.name,a.size))||list.some((x)=>x.state==="uploading"&&same(x.name,x.size))||[...files].slice(0,[...files].indexOf(file)).some((f)=>same(f.name||"file",f.size)));
      if(duplicate)error="A file with this name and size is already in this cell, so it wasn't uploaded again.";
      const u={id:`up_${random()}`,key:random(),file,type,name:file.name||"file",size:file.size,progress:0,state:error?"failed":"uploading",error,retryable:!error||duplicate,duplicate};
      list.unshift(u);
      if(!error){count+=1;this.startUpload(id,field,u);}
    }
    this.uploads.set(cell,list);
    this.refreshFiles(id,field,{open:true});
  }
  startUpload(id,field,u){
    const cell=this.filesCellKey(id,field), adapter=this.model.storage.adapter;
    u.state="uploading";u.progress=0;u.error="";u.duplicate=false;
    const blob=u.file.type===u.type?u.file:new Blob([u.file],{type:u.type});
    adapter.uploadAttachment(id,field,blob,{name:u.name,key:u.key,onProgress:(p)=>{u.progress=p;this.view.updateUploadProgress(u);}}).then((attachment)=>{
      this.model.addAttachment(attachment);
      this.uploads.set(cell,(this.uploads.get(cell)||[]).filter((x)=>x!==u));
      // Confirmed by the server: marked "Uploaded" in the open panel; a toast only when the panel is closed.
      this.freshFiles.add(attachment.id); setTimeout(()=>this.freshFiles.delete(attachment.id),4000);
      const open=document.querySelector("#overlay-root")?.dataset.open===this.filesPanelName(id,field);
      this.refreshFiles(id,field); this.saveFeedback();
      if(!open)this.view.toast(`Added ${u.name}`);
    },(failure)=>{
      u.state="failed";u.error=failure?.message||"The upload failed. Try again.";
      u.retryable=![400,404,413,415,507].includes(failure?.status)&&failure?.code!=="TOO_MANY_FILES";
      this.refreshFiles(id,field); this.saveFeedback();
      if(document.querySelector("#overlay-root")?.dataset.open!==this.filesPanelName(id,field))this.view.toast(`${u.name} wasn't uploaded. Open the cell to try again.`);
    });
  }
  async removeFile(id,field,fileId){
    const cell=this.filesCellKey(id,field);
    this.filesConfirm=null;
    try{await this.model.storage.adapter.deleteAttachment(fileId);}
    catch(error){if(error?.code!==StorageError.CODES.NOT_FOUND){this.filesNotice={cell,text:StorageError.describe(error).message||"The file couldn't be removed. Try again."};this.refreshFiles(id,field);return;}}
    const name=this.model.attachments.get(fileId)?.name||"file";
    this.model.removeAttachment(fileId);
    this.filesNotice=null;
    this.refreshFiles(id,field,{focus:'.file-pick input, [data-action="preview-file"]'});
    this.view.toast(`Removed ${name}`);
  }
  // Loads the open board's attachments once (resource mode, boards with a Files column).
  ensureAttachments(){
    const board=this.model.board, adapter=this.model.storage.adapter;
    if(!this.ready||this.model.screen!=="board"||!board||!this.model.filesAvailable()||!board.columns.some((c)=>c.type==="files"))return;
    const id=String(this.model.serverId(board.id));
    if(this.model.attachmentBoards.has(id)||!adapter.isSavedBoard(id))return;
    // Loading → shown in the Files cells and panel; a failure is shown (with Try again) instead of retrying on every render.
    this.model.attachmentBoards.add(id); this.model.attachmentLoading.add(id); this.model.attachmentErrors.delete(id);
    const startedAt=Date.now();
    const load=adapter.loadAttachments(id).then((items)=>{this.model.replaceBoardAttachments(id,items,startedAt);if(items?.incomplete)this.model.attachmentIncomplete?.add(id);else this.model.attachmentIncomplete?.delete(id);},()=>{this.model.attachmentErrors.add(id);}).finally(()=>{this.model.attachmentLoading.delete(id);this.attachmentLoads?.delete(id);this.refreshFilesCells();});
    (this.attachmentLoads||=new Map()).set(id,load);
  }
  // Redraws every Files cell on the open board, and the Files panel if one is open.
  refreshFilesCells(){
    if(this.model.screen!=="board"||!this.model.board)return;
    const columns=this.model.board.columns.filter((c)=>c.type==="files");
    for(const tr of this.root.querySelectorAll("tr[data-record-context]"))for(const c of columns){const td=tr.querySelector(`td[data-column-key="${CSS.escape(c.key)}"]`);if(td){const row=this.model.rows.find((r)=>String(r.id)===tr.dataset.recordContext);if(row)td.outerHTML=this.view.cell(row,c,this.model);}}
    if(this.filesOpen)this.refreshFiles(this.filesOpen.id,this.filesOpen.field);
  }
  // Live: a colleague added or removed a file → re-read that record's files and redraw its cells (and an open panel).
  async applyRemoteFiles(events){
    const adapter=this.model.storage.adapter;
    const records=[...new Set(events.filter((e)=>e.recordId&&this.model.attachmentBoards.has(String(e.boardId))).map((e)=>e.recordId))];
    for(const recordId of records){
      let items;
      // Answers for the same record can arrive out of order: only the latest request's answer is applied.
      const seq=(this.fileSeq.get(String(recordId))||0)+1; this.fileSeq.set(String(recordId),seq);
      try{items=await adapter.loadRecordAttachments(recordId);}catch{this.model.attachmentBoards.clear();continue;} // reloaded when the connection is back
      if(this.fileSeq.get(String(recordId))!==seq)continue;
      this.model.replaceRecordAttachments(recordId,items);
      if(this.model.screen!=="board"||!this.model.board)continue;
      for(const column of this.model.board.columns.filter((c)=>c.type==="files")){
        this.refreshFiles(recordId,column.key);
        this.flashCell(recordId,column.key);
      }
    }
  }
  // Drag and drop: onto a Files cell or the panel's drop area. Files dropped anywhere else never open in the tab.
  fileDropZone(event){return event.dataTransfer?.types&&[...event.dataTransfer.types].includes("Files")?event.target.closest?.('td.cell[data-type="files"], .file-drop'):null;}
  onFileDrag(event){
    if(!event.dataTransfer?.types||![...event.dataTransfer.types].includes("Files"))return;
    const zone=this.fileDropZone(event);
    event.preventDefault();
    if(event.type==="dragover"){event.dataTransfer.dropEffect=zone?"copy":"none";this.root.querySelectorAll(".is-drop-target").forEach((el)=>el!==zone&&el.classList.remove("is-drop-target"));zone?.classList.add("is-drop-target");return;}
    if(event.type==="dragleave"){if(zone&&!zone.contains(event.relatedTarget))zone.classList.remove("is-drop-target");return;}
    this.root.querySelectorAll(".is-drop-target").forEach((el)=>el.classList.remove("is-drop-target"));
    if(!zone)return;
    const [id,field]=zone.matches(".file-drop")?zone.dataset.dropCell.split(":"):[zone.querySelector(".cell-display")?.dataset.id,zone.dataset.columnKey];
    if(id&&field)this.addFiles(id,field,[...event.dataTransfer.files]);
  }
  // ---- Motion (Phase 4). New rows (yours, a colleague's, an undo) slide in once; rows confirmed deleted by the server
  // slide out before the table re-renders. Nothing waits for an animation before saving.
  trackRows(){
    const board=this.model.screen==="board"?this.model.board:null;
    if(!board){this.rowMemory=null;return;}
    const key=String(this.model.serverId(board.id)), ids=this.model.rows.map((r)=>String(r.id));
    if(!this.rowMemory||this.rowMemory.key!==key||this.model.boardLoadState().state!=="full"&&this.model.boardLoadState().state!=="partial"){this.rowMemory={key,ids:new Set(ids)};return;}
    const known=new Set([...this.rowMemory.ids].map((id)=>this.model.serverId(id)));
    const fresh=ids.filter((id)=>!known.has(this.model.serverId(id)));
    if(fresh.length&&fresh.length<=10)for(const id of fresh)this.view.play(this.root.querySelector(`tr[data-record-context="${CSS.escape(id)}"]`),"row-enter");
    this.rowMemory={key,ids:new Set(ids)};
  }
  // Resolves when the elements have finished leaving (at most ~220 ms; at once with reduced motion).
  animateOut(elements,className="row-exit"){
    const list=elements.filter(Boolean);
    if(!list.length||this.view.reducedMotion())return Promise.resolve();
    return new Promise((resolve)=>{let left=list.length;const done=()=>{left-=1;if(left<=0)resolve();};for(const el of list){el.classList.add(className);el.addEventListener("animationend",done,{once:true});}setTimeout(resolve,240);});
  }
  // File previews: a loading state until the image or PDF has loaded, and a clear message if an image can't be shown.
  watchPreview(){
    const body=document.querySelector("#overlay-root .file-preview-body"), media=body?.querySelector(".file-preview-image, .file-preview-frame");
    if(!media)return;
    const settle=(state)=>{if(!body.isConnected)return;body.dataset.previewState=state;body.classList.remove("is-loading");};
    if(media.matches("img")&&media.complete&&media.naturalWidth)return settle("ready");
    media.addEventListener("load",()=>settle(media.matches("img")&&!media.naturalWidth?"error":"ready"),{once:true});
    media.addEventListener("error",()=>settle("error"),{once:true});
  }
  activeUploads(){let n=0;for(const list of this.uploads?.values()||[])n+=list.filter((u)=>u.state==="uploading").length;return n;}
  // After a column is shown or hidden from the Display columns popover: redraw the table, the views bar and the toolbar,
  // keep the popover open (with its search text) and its keyboard focus.
  refreshViewChrome(){
    const picker=document.querySelector("#overlay-root .column-picker"), query=picker?.querySelector("[data-action=column-picker-search]")?.value||"", focusKey=document.activeElement?.dataset?.key, focusAll=document.activeElement?.dataset?.action==="column-toggle-all";
    this.refreshBoard();
    const tabs=this.root.querySelector(".view-tabs"); if(tabs)tabs.outerHTML=this.view.tabs(this.model);
    const tools=this.root.querySelector(".board-tools"); if(tools)tools.outerHTML=this.view.toolbar(this.model);
    if(picker){this.view.showColumnPicker(this.model,query);const back=focusAll?document.querySelector('#overlay-root [data-action="column-toggle-all"]'):focusKey?document.querySelector(`#overlay-root [data-action="column-toggle"][data-key="${CSS.escape(focusKey)}"]`):null;back?.focus();}
    this.view.fitBoard();
  }
  // Goes to a record found by search (Command Center results and recents only) on the board it is on NOW, by its record ID only (never
  // by its name). Resource mode asks GET /records/:id first (it checks the person may read it; the result's board may be stale,
  // and an archived, deleted or no-longer-accessible record is said so: 403 and 404 read the same, so nothing leaks). Then the
  // board opens (unless it is already open: the view and its unsaved changes stay), the record is added to the loaded rows when
  // it isn't among them (that one record: no further pages), its group is expanded, it is revealed past filters that hide it
  // (BoardModel.reveal), scrolled to, highlighted for 2 s and given keyboard focus, and the address gains ?record=. No editor
  // opens. An Update result (tab "updates") opens the record's Updates tab with that update highlighted: its target is the update.
  // A newer selection, Back/Forward or another board cancels this one (locateToken; the lookup is aborted).
  // fromUrl: started by the address (?record= at start-up or on Back/Forward): it is already in the history.
  async openSearchResult(boardId,workspaceId,recordId,title="",{tab="fields",commentId="",fromUrl=false}={}){
    const m=this.model, token=(this.locateToken=(this.locateToken||0)+1), live=()=>token===this.locateToken;
    this.locateAbort?.abort?.(); const abort=this.locateAbort=typeof AbortController==="function"?new AbortController():null;
    const updates=tab==="updates", adapter=m.storage?.adapter, serverRecordId=String(m.serverId(recordId)??"").toLowerCase();
    const done=(text)=>{if(!live())return;this.locating=null;if(text)this.view.toast(text);this.update();};
    this.view.closeOverlay();
    this.locating=updates?null:{id:serverRecordId,boardId:fromUrl?m.board?.id??null:null};
    let found=null, space=null, board=null;
    const place=()=>`${m.screen}:${m.board?.id??""}`, startPlace=place();
    if(typeof adapter?.locateRecord==="function"&&BoardModel.isRecordId(serverRecordId)){
      try{found=await adapter.locateRecord(serverRecordId,{signal:abort?.signal});}
      catch(error){if(!live()||error?.name==="AbortError")return;const gone=[StorageError.CODES.NOT_FOUND,StorageError.CODES.FORBIDDEN,StorageError.CODES.VALIDATION_ERROR].includes(error?.code);done(gone?"That record was deleted, or you no longer have access to it.":"That record couldn't be checked right now. Try again in a moment.");return;}
      if(!live())return;
      if(place()!==startPlace){this.locating=null;this.locateToken+=1;return;} // the person went to another board or screen meanwhile
      for(const w of m.workspaces){const b=w.boards.find((x)=>String(m.serverId(x.id))===String(found.boardId));if(b){space=w;board=b;break;}}
      if(!board||!found.known){done("That board is no longer available.");return;}
    } else { space=m.workspaces.find((w)=>w.id===m.idOf(workspaceId))||null; board=space?.boards.find((b)=>b.id===m.idOf(boardId))||null; }
    if(!space||space.archived){done("That workspace is no longer available.");return;}
    if(!board||board.archived){done("That board is no longer available.");return;}
    const boardKey=board.id, already=m.screen==="board"&&m.board?.id===boardKey&&m.workspace?.id===space.id;
    // From the address, a record now on another board: that board's address replaces the entry (no Back loop to the old one).
    if(!already){if(fromUrl)this.replaceUrlOnce=true;try{m.openBoard(boardKey,space.id);}catch{this.replaceUrlOnce=false;done("That board is no longer available.");return;}}
    if(found?.archived){done("That record is archived. Open Archived records on this board to restore it.");return;}
    if(this.locating)this.locating.boardId=boardKey;
    this.update();this.replaceUrlOnce=false; // used by this render's syncBoardUrl only; never left for a later, unrelated navigation
    // If the person moves to another board or screen while this waits, stop (never look up records on the wrong board). Each
    // wait stays bounded (10 s, then 8 s).
    const openedScreen=m.screen, stillOnTarget=()=>live()&&m.screen===openedScreen&&m.board?.id===boardKey;
    const abandon=()=>{if(live()){this.locating=null;this.locateToken+=1;}};
    const wait=async(cond,n)=>{for(let i=0;i<n&&cond();i+=1){await new Promise((r)=>setTimeout(r,100));if(!stillOnTarget())return false;}return stillOnTarget();};
    if(!await wait(()=>["loading","none"].includes(m.boardLoadState().state),100))return abandon();
    // This browser's saved copy of the board (state "cached") may still hold a record deleted since it was saved: the server's
    // answer (revalidateBoard, usually a few hundred ms) is awaited before the record is trusted, unless that check failed.
    const copyKey=String(m.serverId(boardKey));
    if(!await wait(()=>m.boardLoadState().state==="cached"&&!m.refreshFailed?.has(copyKey),80))return abandon();
    const match=(r)=>String(r.id)===String(recordId)||String(m.serverId(r.id)).toLowerCase()===serverRecordId;
    let row=m.rows.find(match);
    // Not among the rows loaded here (a large board loaded in pages): that one record, as the server just returned it, joins the
    // adapter's copy and the model's board in one synchronous step (never one without the other: a save would read the
    // difference as a removed record).
    if(!row&&found&&m.boardLoadState().state!=="error"&&typeof adapter?.adoptLocatedRecord==="function"){const adopted=adapter.adoptLocatedRecord(found.record);if(adopted){m.mergeLoadedRecords(boardKey,{records:[adopted],activity:null});row=m.rows.find(match);}}
    if(!row){done("That record is no longer on this board.");return;}
    if(updates){
      this.update();this.view.showRecordForm(m,row,{tab});
      if(commentId)for(let i=0;i<30&&live();i+=1){const card=document.querySelector(`#overlay-root .update-card[data-comment="${CSS.escape(commentId)}"]`);if(card){card.classList.add("is-search-target");card.scrollIntoView({block:"center"});break;}await new Promise((r)=>setTimeout(r,100));}
      return;
    }
    // A large board filters on the server: whether the view leaves this record out is the server's answer (one count limited to
    // this record's ID), so the notice is right even when this browser's copy of a filter differs. Not asked when the view's
    // pages already hold it.
    let excluded=false;
    if(m.boardLoadState().state==="partial"&&m.storage?.canFilterOnServer&&typeof m.storage.countFiltered==="function"&&BoardModel.isRecordId(serverRecordId)&&!m.serverView?.order?.has(String(row.id))&&!m.viewAccess?.()){
      const q=m.serverQuery(), also={op:"and",rules:[...(q.also?.rules||[]),{key:BoardModel.RECORD_ID,cmp:"in",values:[serverRecordId]}]};
      try{excluded=(await m.storage.countFiltered(boardKey,{filter:q.filter,also,q:q.q,archived:q.archived})).total===0;}catch{excluded=false;}
      if(!stillOnTarget())return abandon();
    }
    const group=m.groupOf(row);
    if(m.currentView==="table"&&!m.groupByColumn&&!m.showArchived&&m.board.groups?.includes(group)&&m.isGroupCollapsed(group))m.toggleGroupCollapsed(group,false); // saved as this person's preference, as a manual expand
    m.reveal(row.id,{excluded}); this.locating=null;
    this.searchTarget={id:String(row.id),until:Date.now()+2000};
    this.update();
    this.showSearchTarget(row.id);
  }
  // The located row on screen: its group's window moved to it on a long board (focusRecordControl), or a flat list's "Show more"
  // extended to it; scrolled to the middle, highlighted, and keyboard focus on its first cell (read mode: nothing is edited or
  // opened). Other layouts (list, cards, calendar): its card. → whether it was found on screen.
  showSearchTarget(id){
    const m=this.model, sid=String(id), key=m.visibleColumns[0]?.key||"serial", cell=`button.cell-display[data-field="${CSS.escape(key)}"]`;
    let ok=m.currentView==="table"&&this.focusRecordControl(id,cell);
    if(!ok&&m.currentView==="table"){
      const rows=m.displayRows, i=rows.findIndex((r)=>String(r.id)===sid);
      if(i>=0&&rows.length>AppView.LARGE_BOARD_ROWS){(this.view.rowLimits||=new Map()).set(`${m.board.id}|all:`,Math.ceil((i+1)/AppView.ROW_WINDOW)*AppView.ROW_WINDOW);this.update();ok=this.focusRecordControl(id,cell);}
    }
    if(!ok){const card=this.root.querySelector(`[data-action="edit"][data-id="${CSS.escape(sid)}"]`);if(card){card.focus({preventScroll:true});card.scrollIntoView({block:"center",inline:"nearest"});ok=true;}}
    this.root.querySelector(`tr[data-record-context="${CSS.escape(sid)}"]`)?.scrollIntoView({block:"center",inline:"nearest"});
    this.scheduleVirtual(); this.reapplySearchTarget();
    clearTimeout(this.searchTargetTimer); this.searchTargetTimer=setTimeout(()=>this.reapplySearchTarget(),2100);
    return ok;
  }
  // The located row keeps its highlight through redraws for its 2 s, while it is still the revealed record.
  reapplySearchTarget(){
    const t=this.searchTarget; if(!t&&!this.root?.querySelector(".is-search-target:not(.update-card)"))return;
    const on=Boolean(t)&&Date.now()<t.until&&String(this.model.revealRecordId)===t.id;
    for(const el of this.root.querySelectorAll(".is-search-target:not(.update-card)"))if(!on||(el.dataset.recordContext??el.dataset.id)!==t.id)el.classList.remove("is-search-target");
    if(!on){this.searchTarget=null;return;}
    (this.root.querySelector(`tr[data-record-context="${CSS.escape(t.id)}"]`)||this.root.querySelector(`[data-action="edit"][data-id="${CSS.escape(t.id)}"]`))?.classList.add("is-search-target");
  }
  // ?record= on a board link: the record located from search (syncBoardUrl writes it, applyBoardUrl reads it). While a locate
  // is under way on this board, its ID; then the revealed record's server ID. null: none (a record not saved yet has no ID).
  recordParamFor(model){
    const l=this.locating; if(l?.boardId&&l.boardId===model.board?.id&&BoardModel.isRecordId(l.id))return l.id;
    const id=model.revealRecordId?String(model.serverId(model.revealRecordId)):""; return BoardModel.isRecordId(id)?id.toLowerCase():null;
  }
  // The address names a record (start-up, Back/Forward): locate it again; no ?record= any more: the reveal ends (and any locate
  // still running stops). → whether the screen changed at once.
  applyRecordParam(hit){
    let id=null; try{id=new URLSearchParams(window.location.search).get("record");}catch{id=null;}
    const m=this.model;
    if(!id||!BoardModel.isRecordId(id)){
      if(this.locating){this.locateToken=(this.locateToken||0)+1;this.locateAbort?.abort?.();this.locating=null;}
      if(m.revealRecordId){m.clearReveal();this.searchTarget=null;return true;}
      return false;
    }
    id=id.toLowerCase();
    if(this.locating?.id===id||(m.revealRecordId&&String(m.serverId(m.revealRecordId)).toLowerCase()===id&&m.revealedRow))return false;
    this.locating={id,boardId:hit.board.id};
    setTimeout(()=>this.openSearchResult(hit.board.id,hit.workspace.id,id,"",{fromUrl:true}),0);
    return false;
  }
  // Home's "Assigned to me" and My work's cross-board table (not search): production's openSearchResult (a262257), restored
  // UNCHANGED under this name (owner decision: only Search JARC locates records in their board). It opens the record's side
  // editor. Note: it still has production's name fallback on a partly loaded board (model.query = title) — the owner decides
  // that separately. It never uses locateRecord / adoptLocatedRecord.
  // (Production wording kept below; here it serves Home's "Assigned to me" and My work only.) Opens a record found by search (Command Center, recents), also on a board not opened yet: waits for its records,
  // then opens the record's drawer (tab "updates" for an Update, with that update highlighted). A result that went
  // stale is reported plainly and never replaced by another record: a missing workspace or board stops before
  // navigating; a deleted, archived or no-longer-accessible record is checked with the server and said so.
  async openRecordFromList(boardId,workspaceId,recordId,title="",{tab="fields",commentId=""}={}){
    this.view.closeOverlay();
    const space=this.model.workspaces.find((w)=>w.id===workspaceId);
    if(!space||space.archived){this.view.toast("That workspace is no longer available.");return;}
    try{this.model.openBoard(boardId,workspaceId);}catch{this.view.toast("That board is no longer available.");return;}
    this.update();
    // The board this result opened: if the person moves to another board while we wait, stop (never poll or look up records on
    // the wrong board). Each wait below stays bounded (10 s, then 8 s).
    const openedId=this.model.board?.id;
    const target=String(this.model.serverId(boardId));
    const openedScreen=this.model.screen;
    const stillOnTarget=()=>this.model.screen===openedScreen&&Boolean(this.model.board)&&(this.model.board.id===openedId||String(this.model.serverId(this.model.board.id))===target);
    const find=()=>this.model.rows.find((r)=>String(r.id)===String(recordId)||String(this.model.serverId(r.id))===String(recordId));
    for(let i=0;i<100&&!find()&&["loading","none"].includes(this.model.boardLoadState().state);i+=1){await new Promise((r)=>setTimeout(r,100));if(!stillOnTarget())return;}
    // This browser's saved copy of the board (state "cached") may still hold a record deleted since it was saved: the server's
    // answer (revalidateBoard, usually a few hundred ms) is awaited before the record is trusted, unless that check failed.
    const copyKey=target;
    for(let i=0;i<80&&this.model.boardLoadState().state==="cached"&&!this.model.refreshFailed?.has(copyKey);i+=1){await new Promise((r)=>setTimeout(r,100));if(!stillOnTarget())return;}
    if(!stillOnTarget())return;
    const row=find();
    if(row){
      this.update();this.view.showRecordForm(this.model,row,{tab});
      if(commentId)for(let i=0;i<30;i+=1){const card=document.querySelector(`#overlay-root .update-card[data-comment="${CSS.escape(commentId)}"]`);if(card){card.classList.add("is-search-target");card.scrollIntoView({block:"center"});break;}await new Promise((r)=>setTimeout(r,100));}
      return;
    }
    // Not among the records loaded here (e.g. a very large board): show the board searched for it instead.
    if(this.model.boardLoadState().state==="partial"&&title){this.model.query=title;this.update();this.view.toast(`Showing records matching “${title}”`);return;}
    const adapter=this.model.storage?.adapter;
    if(typeof adapter?.searchGlobal==="function"&&/^[0-9a-f]{24}$/.test(String(recordId))){
      try{const {record}=await adapter.request("GET",`/records/${recordId}`);if(record?.archived){this.view.toast("That record is archived. Open Archived records on this board to restore it.");return;}}
      catch{this.view.toast("That record was deleted, or you no longer have access to it.");return;}
    }
    this.view.toast("That record is no longer on this board.");
  }
  // The palette shortcut: ⌘ K on macOS, Ctrl K elsewhere. Typing in a multi-line or rich-text field keeps the key.
  isPaletteShortcut(event){
    if(event.altKey||event.shiftKey||String(event.key).toLowerCase()!=="k")return false;
    const mac=typeof CommandCenter==="function"&&CommandCenter.isMac();
    if(mac?!event.metaKey:!event.ctrlKey)return false;
    return !event.target?.matches?.('textarea,[contenteditable="true"]');
  }
  // A colleague's change highlights its cell for 1.6 s. The highlight is remembered, so a redraw of the table in that
  // time (e.g. other live changes arriving) keeps showing it instead of wiping it.
  // cls: "remote-flash" (a colleague's change) or "save-refused-flash" (this person's change the server refused, reverted).
  flashCell(id,field,cls="remote-flash",ms=1600){
    (this.flashes ||= new Map()).set(`${id}|${field}`,{until:Date.now()+ms,cls});
    this.reapplyFlashes();
    setTimeout(()=>this.reapplyFlashes(),ms+50);
  }
  reapplyFlashes(){
    if(!this.flashes?.size)return;
    const now=Date.now();
    for(const [key,{until,cls}] of this.flashes){
      const [id,field]=key.split("|"), td=this.root.querySelector(`tr[data-record-context="${CSS.escape(id)}"] td[data-column-key="${CSS.escape(field)}"]`);
      if(until<=now){this.flashes.delete(key);td?.classList.remove(cls);continue;}
      td?.classList.add(cls);
    }
  }
  // ---- Phase 6: undo / redo (Ctrl+Z, Ctrl+Shift+Z, Ctrl+Y outside text fields), cell ranges, copy / paste / clear.
  undoRedo(redo=false){
    if(this.busy)return;
    const label=redo?this.model.redo():this.model.undo();
    this.update();
    this.view.toast(label);
  }
  coord(cell){return cell?{id:cell.dataset.id,field:cell.dataset.field}:null;}
  // Visible grid order: rows as shown, columns as shown.
  gridOrder(){
    const trs=[...this.root.querySelectorAll(".editable-table tbody tr[data-record-context]")];
    return {rows:trs.map((tr)=>tr.dataset.recordContext),cols:[...(trs[0]?.querySelectorAll(".cell-display")||[])].map((c)=>c.dataset.field)};
  }
  clearRange(){this.cellRange=null;this.root.querySelectorAll(".cell-in-range").forEach((td)=>td.classList.remove("cell-in-range"));}
  // The selected rectangle: { rows: [ids], cols: [fields] } (just the focused cell when there is no range).
  rangeCells(focused){
    const {rows,cols}=this.gridOrder(), a=this.cellRange?.anchor||this.coord(focused), b=this.cellRange?.focus||a;
    if(!a)return {rows:[],cols:[]};
    const r=[rows.indexOf(String(a.id)),rows.indexOf(String(b.id))].sort((x,y)=>x-y), c=[cols.indexOf(a.field),cols.indexOf(b.field)].sort((x,y)=>x-y);
    if(r[0]<0||c[0]<0)return {rows:[],cols:[]};
    return {rows:rows.slice(r[0],r[1]+1),cols:cols.slice(c[0],c[1]+1)};
  }
  paintRange(){
    this.root.querySelectorAll(".cell-in-range").forEach((td)=>td.classList.remove("cell-in-range"));
    if(!this.cellRange?.focus)return;
    const {rows,cols}=this.rangeCells(null);
    for(const id of rows)for(const field of cols)this.root.querySelector(`tr[data-record-context="${CSS.escape(String(id))}"] td[data-column-key="${CSS.escape(field)}"]`)?.classList.add("cell-in-range");
  }
  extendRange(cell,key){
    const next=this.adjacentCell(cell,key);if(!next)return;
    if(!this.cellRange)this.cellRange={anchor:this.coord(cell)};
    this.cellRange.focus=this.coord(next);this.paintRange();this.extendingRange=true;next.focus();this.extendingRange=false;
  }
  focusedCell(){const el=document.activeElement;return el?.classList?.contains("cell-display")&&this.root.contains(el)?el:null;}
  // ArrowDown/Up past the rows drawn (a long board draws rows near the viewport only) or past the end of a group: the next
  // record comes from the board's order, its group's rows are drawn around it if needed (focusRecordControl), and focus moves
  // to the same column there. The next expanded group follows the last row of a group. No request, no full redraw.
  moveBeyondDrawn(cell,step){
    const tbody=cell.closest("tbody.board-group[data-group]"), field=cell.dataset.field, m=this.model;
    if(!tbody||!field)return false;
    const drawn=m.displayRows, rowsOf=(name)=>drawn.filter((r)=>m.groupOf(r)===name);
    const name=tbody.dataset.group, list=rowsOf(name), i=list.findIndex((r)=>String(r.id)===String(m.idOf(cell.dataset.id)));
    let target=i>=0?list[i+step]:null;
    if(!target){
      const groups=[...this.root.querySelectorAll(".editable-table tbody.board-group[data-group]")].map((b)=>b.dataset.group);
      for(let g=groups.indexOf(name)+step;g>=0&&g<groups.length;g+=step){if(m.isGroupCollapsed?.(groups[g]))continue;const rows=rowsOf(groups[g]);if(rows.length){target=step>0?rows[0]:rows.at(-1);break;}}
    }
    return Boolean(target)&&this.focusRecordControl(target.id,`.cell-display[data-field="${CSS.escape(field)}"]`);
  }
  // Ctrl/⌘ + Enter: select or unselect the focused record. Shift + Enter: also every record between the last one selected and
  // this one, in the order they are on screen — never records in collapsed groups or filtered out. The bulk actions are those of
  // the checkboxes.
  selectFocusedRecord(target,{extend=false}={}){
    const tr=target?.closest?.("tr[data-record-context]"), m=this.model; if(!tr)return false;
    const id=m.idOf(tr.dataset.recordContext), focus=document.activeElement;
    if(extend&&this.lastSelected!==undefined&&this.lastSelected!==null){
      const order=m.screenRows(), a=order.findIndex((r)=>r.id===this.lastSelected), b=order.findIndex((r)=>r.id===id);
      if(a<0||b<0){m.selected.add(id);}else{const [s,e]=a<b?[a,b]:[b,a];for(let k=s;k<=e;k+=1)m.selected.add(order[k].id);}
    }else if(m.selected.has(id))m.selected.delete(id);else m.selected.add(id);
    this.lastSelected=id;
    this.update();
    const again=focus?.dataset?.id&&this.root.querySelector(`.cell-display[data-id="${CSS.escape(focus.dataset.id)}"][data-field="${CSS.escape(focus.dataset.field||"")}"]`);
    again?.focus({preventScroll:true});
    this.view.toast(m.selected.size?`${m.selected.size} selected`:"Nothing selected",true);
    return true;
  }
  // Ctrl/⌘ + G: collapse all groups; when they are all collapsed already, expand them all.
  toggleAllBoardGroups(){
    const m=this.model, all=m.board?.groups||[];
    if(all.length&&all.every((g)=>m.isGroupCollapsed(g))){const n=m.collapseAllGroups(false);this.update();this.root.querySelector(".board-group[data-group] [data-action=\"group-toggle\"]:not(:disabled)")?.focus();this.view.toast(`Expanded ${n} group${n===1?"":"s"}`);return n;}
    return this.collapseAllBoardGroups({via:"keyboard"});
  }
  // Ctrl/⌘ + click a column header: that column joins the sort (in the order clicked); clicking it again reverses it.
  addSortColumn(key){
    const m=this.model, column=m.board?.columns.find((c)=>c.key===key);
    if(!column){this.view.toast("This column can't be added to the sort.");return;}
    const list=[...(m.liveOrderBy||[])];
    if(!list.length&&m.sortKey&&!m.manualSort&&m.sortKey!==key&&m.board.columns.some((c)=>c.key===m.sortKey))list.push({key:m.sortKey,dir:m.sortDirection==="desc"?"desc":"asc"});
    const i=list.findIndex((s)=>s.key===key);
    if(i<0&&list.length>=BoardModel.SORT_LEVELS){this.view.toast(`A sort can have at most ${BoardModel.SORT_LEVELS} levels. Remove one in Sort first.`);return;} // T3: the server takes four
    if(i>=0)list[i]={key,dir:list[i].dir==="asc"?"desc":"asc"};else list.push({key,dir:"asc"});
    m.viewOrderBy=list; m.sortKey=""; m.manualSort=false;
    this.update();
    const label=(s)=>`${m.board.columns.find((c)=>c.key===s.key)?.label||s.key} ${s.dir==="asc"?"↑":"↓"}`;
    this.view.toast(`Sorted by ${list.map(label).join(", then ")}`);
  }
  // Ctrl/⌘ + X on cells: copy them (as Ctrl/⌘ + C), then clear them as Delete does (same checks; one undo step). Text selected in
  // a field or on the page: the browser's own cut.
  onCut(event){
    const cell=this.focusedCell();if(!cell||window.getSelection()?.toString()||this.model.screen!=="board")return;
    if(this.model.board?.source?.readOnly){event.preventDefault();this.view.toast("This board is read-only.");return;}
    this.onCopy(event);
    if(event.defaultPrevented){this.clearCells(cell);this.clearRange();}
  }
  onCopy(event){
    const cell=this.focusedCell();if(!cell||window.getSelection()?.toString())return;
    const {rows,cols}=this.rangeCells(cell);if(!rows.length)return;
    const columns=cols.map((f)=>this.model.board.columns.find((c)=>c.key===f)), byId=new Map(this.model.rows.map((r)=>[String(r.id),r]));
    const tsv=rows.map((id)=>columns.map((c)=>c?this.model.copyValue(byId.get(String(id)),c):"").join("\t")).join("\n");
    event.clipboardData.setData("text/plain",tsv);event.preventDefault();
    const n=rows.length*cols.length;this.view.toast(n===1?"Copied":`Copied ${n} cells`);
  }
  // Pasting: tab-separated text from JARC or a spreadsheet, from the focused cell (a single value fills a selected
  // range). Each value is checked against its column; invalid ones are skipped and reported. Replacing more than one
  // filled cell asks first. One undo step.
  onPaste(event){
    const cell=this.focusedCell();if(!cell||this.model.screen!=="board")return;
    const text=event.clipboardData?.getData("text/plain");if(typeof text!=="string")return;
    event.preventDefault();
    const grid=text.replace(/\r/g,"").replace(/\n$/,"").split("\n").map((line)=>line.split("\t"));
    const {rows,cols}=this.gridOrder(), range=this.rangeCells(cell), single=grid.length===1&&grid[0].length===1;
    const startRow=rows.indexOf(range.rows[0]), startCol=cols.indexOf(range.cols[0]);
    const targets=[];
    if(single&&this.cellRange?.focus){for(const id of range.rows)for(const field of range.cols)targets.push({id,field,text:grid[0][0]});}
    else grid.forEach((line,ri)=>line.forEach((value,ci)=>{const id=rows[startRow+ri],field=cols[startCol+ci];if(id!==undefined&&field!==undefined)targets.push({id,field,text:value});}));
    const byId=new Map(this.model.rows.map((r)=>[String(r.id),r])), changes=[];
    let skipped=0, overwrites=0; const linkCells=[]; // linkCells: the column of every Connect / Mirror cell refused
    for(const t of targets){
      const row=byId.get(String(t.id)), column=this.model.board.columns.find((c)=>c.key===t.field);
      if(!row||!column){skipped+=1;continue;}
      const value=this.model.pasteValue(column,t.text);
      if(value===BoardModel.INVALID&&(column.type==="connect"||column.type==="mirror"))linkCells.push(column); // FU-O2-CONNECT: links aren't pasted
      if(value===BoardModel.INVALID||(column.required&&!this.model.hasValue(value))){skipped+=1;continue;}
      if(JSON.stringify(row[t.field]??"")===JSON.stringify(value))continue;
      if(this.model.hasValue(row[t.field]))overwrites+=1;
      changes.push({id:row.id,field:t.field,value});
    }
    const refused=this.pasteRefusal(linkCells);
    if(!changes.length&&linkCells.length&&linkCells.length===skipped){this.view.toast(refused.nothing);return;}
    if(!changes.length){this.view.toast(skipped?`Nothing pasted: ${skipped} value${skipped===1?" doesn't":"s don't"} fit ${skipped===1?"its column":"their columns"}${refused?`. ${refused.nothing}`:""}`:"Nothing to change");return;}
    this.pendingPaste={changes,skipped,refused};
    if(overwrites>1){this.view.showConfirm(`Replace ${overwrites} filled cells?`,`Pasting changes ${changes.length} cell${changes.length===1?"":"s"}, including ${overwrites} that already have values. Undo is available afterwards.`,"confirm-paste","","Replace");return;}
    this.applyPaste();
  }
  // What a paste says about the Connect / Mirror cells it left alone (cells: their columns, one per cell), or null without any.
  // nothing: no cell was pasted; partial: other cells were, so it counts the cells left out and says no link came back (a cut link
  // returns only with Undo). The link picker is named only for columns where it can be used now.
  pasteRefusal(cells){
    if(!cells.length)return null;
    const connect=cells.filter((c)=>c.type==="connect"), mirrors=cells.length-connect.length;
    const columns=[...new Set(connect)], usable=columns.filter((c)=>this.model.linkPickerUsable(c));
    const picker=usable.length?` Use the link picker in ${usable.length===columns.length?"the link cell":usable.map((c)=>c.label).join(", ")}.`:"";
    const what=connect.length?mirrors?"Links and mirrored values":"Links":"Mirrored values", n=(k,name)=>`${k} ${name} cell${k===1?"":"s"}`;
    return {count:cells.length,cells:[connect.length&&n(connect.length,"link"),mirrors&&n(mirrors,"mirrored")].filter(Boolean).join(", "),nothing:`${what} can't be pasted.${picker}`,partial:connect.length?`No links were added or restored.${picker}`:`${what} can't be pasted.`};
  }
  applyPaste(){
    const pending=this.pendingPaste;this.pendingPaste=null;if(!pending)return;
    const n=this.model.updateCells(pending.changes,"Paste undone");
    this.update();
    const refused=pending.refused, other=pending.skipped-(refused?.count||0), invalid=`not valid for ${other===1?"its column":"those columns"}`;
    this.view.toast(`Pasted ${n} cell${n===1?"":"s"}${pending.skipped?` · ${pending.skipped} skipped${refused?`: ${refused.cells}${other?`, ${other} ${invalid}`:""}. ${refused.partial}`:` (${invalid})`}`:""}`,true);
  }
  // Delete / Backspace on a focused cell or range: empties the cells that can be emptied (not required ones, not
  // People/Files/Group). Undo is available.
  clearCells(cell){
    const {rows,cols}=this.rangeCells(cell), byId=new Map(this.model.rows.map((r)=>[String(r.id),r])), changes=[];
    for(const id of rows)for(const field of cols){
      const row=byId.get(String(id)), column=this.model.board.columns.find((c)=>c.key===field);
      if(!row||!column||column.required||["owner","files","group"].includes(column.type)||!this.model.hasValue(row[field]))continue;
      changes.push({id:row.id,field,value:column.type==="checkbox"?false:this.model.isMultiColumn(column)?[]:""});
    }
    if(!changes.length)return;
    const n=this.model.updateCells(changes,"Clear undone");
    this.update();
    this.view.toast(`Cleared ${n} cell${n===1?"":"s"}`,true);
  }
  // Row order is shared by the whole board, so rows are reordered in Main Table without a sort (never from a view).
  rowDragBlocked(){ if(this.model.activeView)return "Rows can be reordered in Main Table (row order is shared by every view)."; if(this.model.showArchived)return "Archived records can't be reordered."; if(this.model.sortKey&&!this.model.manualSort)return "Clear the sort to reorder rows by hand."; return ""; }
  // ---- Connect picker: links of one cell, edited as a draft and saved together (one record change; undo as usual).
  openConnectPicker(row,column){
    const board=this.model.linkableBoards.find((b)=>b.id===column.link?.boardId);
    this.connectDraft={boardArchived:this.model.linkedBoardArchived?.(column.key)===true,rowId:row.id,key:column.key,label:column.label,multiple:column.multiple===true,ids:[...this.model.valueList(row[column.key])],names:new Map(),query:"",results:[],next:null,loading:true,boardName:board?.name||"",column,partial:this.model.relatedPartial?.(row,column.key)||null};
    this.view.showConnectPicker(this.model,this.connectDraft);
    this.searchConnect("");
  }
  // Search (debounced by the input handler) or, with more, the next 20 of the same search ("Load more").
  async searchConnect(text,{more=false}={}){
    const d=this.connectDraft;if(!d)return;
    if(more&&(!d.next||d.loading))return;
    const cursor=more?d.next:null;
    if(!more){d.query=text;d.results=[];d.next=null;}
    d.loading=true;d.error="";const token=(this.connectToken=(this.connectToken||0)+1);
    if(more)this.renderConnectPicker();
    try{const found=await this.model.linkableRecords(d.column,d.query,cursor);if(token!==this.connectToken||this.connectDraft!==d)return;const seen=new Set(d.results.map((r)=>r.id));d.results=[...d.results,...found.items.filter((r)=>!seen.has(r.id))];d.next=found.next;found.items.forEach((r)=>d.names.set(r.id,r.name));}
    catch(error){if(token!==this.connectToken)return;if(!more)d.results=[];d.next=null;d.error="The linked board's records didn't arrive. You may not be able to open it any more.";}
    d.loading=false;
    this.renderConnectPicker();
  }
  // Redraws the picker's lists only (the search box and the focused control stay where they are).
  renderConnectPicker(){
    const d=this.connectDraft,form=document.querySelector(".connect-picker"),body=form?.querySelector(".connect-picker-body");if(!d||!body)return;
    const active=document.activeElement,link=active?.dataset?.link,slot=active?.dataset?.slot,wasMore=active?.dataset?.action==="connect-more",inBody=body.contains(active);
    body.innerHTML=this.view.connectPickerBody(this.model,d);
    if(!inBody)return;
    const back=(link&&body.querySelector(`[data-link="${CSS.escape(link)}"]`))||(slot!==undefined&&body.querySelector(`[data-slot="${CSS.escape(slot)}"]`))||(wasMore&&(body.querySelector('[data-action="connect-more"]')||body.querySelectorAll('.relation-results [data-action="connect-toggle"]')[d.results.length-1]))||form.querySelector('[data-action="connect-search"]');
    back?.focus({preventScroll:false});
  }
  toggleConnect(input){
    const d=this.connectDraft;if(!d)return;
    // A locked "Unavailable record" is addressed by its place in the list (its ID is never put on screen).
    if(input.dataset.slot!==undefined){const i=Number(input.dataset.slot);if(!input.checked&&Number.isInteger(i)&&i>=0&&i<d.ids.length)d.ids=d.ids.filter((_,n)=>n!==i);this.renderConnectPicker();return;}
    const id=input.dataset.link;if(!/^[0-9a-f]{24}$/.test(id||""))return;
    if(input.checked){
      if(d.multiple&&!d.ids.includes(id)&&d.ids.length>=AppView.CONNECT_MAX){input.checked=false;this.view.toast(`A cell can hold at most ${AppView.CONNECT_MAX} links`);return;}
      d.ids=d.multiple?[...new Set([...d.ids,id])]:[id];
    }else d.ids=d.ids.filter((x)=>x!==id); // duplicates can't happen
    this.renderConnectPicker();
  }
  // ↓ / ↑ between the search box, the records and Load more; Enter saves (also from a record); Space ticks (native); Esc closes.
  connectKey(event){
    const form=event.target.closest(".connect-picker");if(!form)return false;
    if(event.key==="ArrowDown"||event.key==="ArrowUp"){
      const stops=[form.querySelector('[data-action="connect-search"]'),...form.querySelectorAll('.connect-picker-body [data-action="connect-toggle"]:not(:disabled), .connect-picker-body [data-action="connect-more"]:not(:disabled)')].filter(Boolean);
      const at=stops.indexOf(event.target);if(at<0)return false;
      const next=stops[Math.max(0,Math.min(stops.length-1,at+(event.key==="ArrowDown"?1:-1)))];
      event.preventDefault();next?.focus();next?.scrollIntoView?.({block:"nearest"});return true;
    }
    if(event.key==="Enter"&&event.target.dataset?.action==="connect-toggle"){event.preventDefault();form.requestSubmit();return true;}
    if(event.key==="Enter"&&event.target.dataset?.action==="connect-search"){event.preventDefault();clearTimeout(this.connectSearchTimer);form.requestSubmit();return true;}
    return false;
  }
  saveConnect(){
    const d=this.connectDraft;if(!d)return;this.connectDraft=null;
    const row=this.model.rows.find((r)=>r.id===d.rowId);if(!row){this.view.closeOverlay();return;}
    for(const id of d.ids){const n=d.names.get(id);if(n!==undefined)this.model.relatedState().names.set(id,{name:n,archived:false});}
    if(JSON.stringify(this.model.valueList(row[d.key]))!==JSON.stringify(d.ids)){this.model.updateCell(d.rowId,d.key,d.ids);this.model.invalidateRelated(d.rowId);}
    this.view.closeOverlay();this.update();
  }
  async loadBacklinks(row){
    if(!this.model.relationsAvailable)return;
    const id=this.model.serverId(row.id);if(!/^[0-9a-f]{24}$/.test(id))return;
    const token=(this.backlinksToken=(this.backlinksToken||0)+1);
    let out=null;try{out=await this.model.storage.backlinks(id);}catch{out=null;}
    const drawer=document.querySelector(".record-drawer");
    if(!out||token!==this.backlinksToken||!drawer||String(drawer.querySelector('[name="id"]')?.value)!==String(row.id)||drawer.querySelector(".drawer-backlinks"))return;
    if(!out.items.length&&!out.partial)return; // nothing visible links here: nothing to show (and nothing hidden is hinted at)
    const grid=drawer.querySelector(".record-form-grid");if(!grid)return;
    grid.insertAdjacentHTML("beforeend",this.view.backlinksPanel(out));
  }
  // Linked-record drawer: the linked record as the server returns it to this person; never a name or field it didn't send.
  async openLinkedRecord(button){
    const id=button.dataset.link,back=button.closest(".record-drawer")?.querySelector('[name="id"]')?.value||this.model.rows.find((r)=>this.model.valueList(r[button.closest("[data-column-key]")?.dataset.columnKey]).includes(id))?.id||null;
    const board=this.model.linkableBoards.find((b)=>b.id===String(button.dataset.board))||null,token=(this.linkedToken=(this.linkedToken||0)+1);
    this.view.showLinkedRecord(this.model,{state:"loading",board,back});
    let record=null;try{record=await this.model.storage.linkedRecord(id);}catch{record=null;}
    if(token!==this.linkedToken||!document.querySelector(".linked-record-drawer"))return;
    this.view.showLinkedRecord(this.model,{state:record&&String(record.id)===String(id)?"ready":"unavailable",record,board,back});
  }
  openCell(button){
    const id=this.model.idOf(button.dataset.id), field=button.dataset.field, row=this.model.rows.find((r)=>r.id===id), column=this.model.board.columns.find((c)=>c.key===field);
    if(!row||!column)return;
    if(this.convertingCell(column))return;
    if(column.type==="checkbox"){this.model.updateCell(id,field,!row[field]);this.patchCell(id,field,true);return;}
    if(column.type==="files"){button.scrollIntoView({block:"nearest",inline:"nearest"});this.openFiles(id,field);return;}
    // Owner decision 2026-12-04: "Restricted" for a column this person isn't authorized for, Connect on or off (authorization first).
    if(column.type==="mirror"){const a=this.model.accessState(field);this.view.toast(a==="restricted"?"Restricted":a==="connect-broken"?"The board this column mirrors was deleted":a==="mirror-off"||a==="mirror-out-of-scope"?AppView.MIRROR_STATE_TEXT[a]:"Mirrored from a linked board: edit it there");return;}
    if(column.type==="connect"){const a=this.model.accessState(field);if(a==="restricted"){this.view.toast("Restricted: links can't be shown or changed");return;}if(a==="broken"){this.view.toast("The linked board was deleted: links can't be added");return;}if(!this.model.relationsAvailable){this.view.toast("Connect columns are switched off for now: links can't be changed");return;}this.openConnectPicker(row,column);return;}
    if(this.view.isChoiceColumn(column)){
      button.scrollIntoView({block:"nearest",inline:"nearest"});
      const needPeople=column.type==="owner"&&this.model.storage.adapter.loadPeople&&!this.model.peopleLoaded;
      const opened=this.togglePanel(`cell-${id}-${field}`,()=>this.view.showCellOptions(this.model,row,column,{loading:needPeople}));
      if(opened&&needPeople)this.loadPeople(true).then(()=>{if(this.root.querySelector(`.cell-options-popover[data-cell="${CSS.escape(`${id}:${field}`)}"]`)){this.view.showCellOptions(this.model,this.model.rows.find((r)=>r.id===id)||row,column);this.markPanel(`cell-${id}-${field}`);}});
      return;
    }
    this.openCellEditor(button.closest("td"),row,column);
  }
  // A column the server is converting (G4 columnState) is read-only: say so instead of opening an editor the server would refuse.
  convertingCell(column){if(!this.model.isConvertingColumn?.(column.key))return false;this.view.toast(`${column.label} is being converted to another type. It can be edited again when the conversion finishes.`);return true;}
  openCellEditor(td,row,column,seed=null){
    if(!td||this.convertingCell(column))return;
    td.classList.add("is-editing"); td.innerHTML=this.view.cellInput(row,column);
    const input=td.querySelector(".cell-input"); input.focus();
    if(seed!==null)input.value=seed; else try{input.select();}catch{}
  }
  commitCell(input,move="stay"){
    if(input.dataset.done)return; input.dataset.done="1";
    const id=this.model.idOf(input.dataset.id), field=input.dataset.field, column=this.model.board.columns.find((c)=>c.key===field), value=input.value;
    let note="";
    if(column&&value!==input.dataset.original&&input.dataset.remoteValue!==undefined&&value!==input.dataset.remoteValue&&input.checkValidity()){
      this.patchCell(id,field,false); this.conflict={id,field,mine:value};
      const theirs=this.model.valueText(column,this.model.rows.find((r)=>r.id===id)?.[field]);
      this.view.showConfirm(`${input.dataset.remoteBy} changed ${column.label}`,`While you were editing, ${input.dataset.remoteBy} changed it to “${theirs||"empty"}”. Keep your value “${value}” instead? Cancel keeps ${input.dataset.remoteBy}’s value.`,"conflict-keep-mine","",`Keep mine`);
      this.conflictState=true; this.saveFeedback();
      return;
    }
    if(column&&value!==input.dataset.original){
      // Links: only http, https, mailto and tel (the server refuses other schemes on new writes, e.g. javascript:).
      const typed=value.trim()&&((column.type==="link"&&(!input.checkValidity()||!this.view.safeHref(value,"link")))||(column.type==="email"&&!input.checkValidity()))?this.typedValidationMessage(column.type):"";
      if(column.required&&!value.trim())note=`${column.label} can't be empty`;
      else if(typed)note=`${column.label} not saved: ${typed}`;
      else if(!input.checkValidity())note=`${column.label} not saved: ${input.validationMessage}`;
      else { if(["link","email","phone"].includes(column.type))this.lastTypedEdit={type:column.type,label:column.label,at:Date.now()}; this.model.updateCell(id,field,value); }
    }
    this.patchCell(id,field,move!=="none");
    if(note)this.view.toast(note);
    // A refused value: the cell briefly shows the problem where it happened (the toast carries the message).
    if(note)this.view.play(this.root.querySelector(`tr[data-record-context="${CSS.escape(String(id))}"] td[data-column-key="${CSS.escape(field)}"]`),"cell-rejected");
    if(move==="next"||move==="prev"){const cell=this.cellButton(id,field);(this.adjacentCell(cell,move==="next"?1:-1)||cell)?.focus();}
  }
  cancelCell(input){input.dataset.done="1";this.patchCell(this.model.idOf(input.dataset.id),input.dataset.field,true);}
  cellInputKey(event){
    const input=event.target;
    if(event.key==="Escape"){event.preventDefault();this.cancelCell(input);}
    else if(event.key==="Enter"&&!(input.tagName==="TEXTAREA"&&event.shiftKey)){event.preventDefault();this.commitCell(input,"stay");}
    else if(event.key==="Tab"){event.preventDefault();this.commitCell(input,event.shiftKey?"prev":"next");}
  }
  // Spreadsheet-style movement between cell buttons within one table. dir: 1 / -1 (reading order) or an arrow key.
  adjacentCell(cell,dir){
    if(!cell)return null;
    const tr=cell.closest("tr"), rows=[...cell.closest("tbody").querySelectorAll("tr[data-record-context]")], inRow=(r)=>[...r.querySelectorAll(".cell-display")];
    if(dir===1||dir===-1){const all=rows.flatMap(inRow);return all[all.indexOf(cell)+dir]||null;}
    const ci=inRow(tr).indexOf(cell), ri=rows.indexOf(tr);
    if(dir==="ArrowLeft")return inRow(tr)[ci-1]||null;
    if(dir==="ArrowRight")return inRow(tr)[ci+1]||null;
    const other=rows[ri+(dir==="ArrowUp"?-1:1)]; return other?inRow(other)[ci]||null:null;
  }
  cellKey(event){
    const cell=event.target, key=event.key; if(event.ctrlKey||event.metaKey||event.altKey)return false;
    if(event.shiftKey&&key.startsWith("Arrow")){event.preventDefault();this.extendRange(cell,key);return true;}
    if(key==="Delete"||key==="Backspace"){event.preventDefault();this.clearCells(cell);this.clearRange();return true;}
    if(key==="Escape"&&this.cellRange){this.clearRange();return true;}
    if(key==="Tab"){this.clearRange();const next=this.adjacentCell(cell,event.shiftKey?-1:1);if(next){event.preventDefault();next.focus();}return true;}
    if(key.startsWith("Arrow")){this.clearRange();const next=this.adjacentCell(cell,key);if(next){event.preventDefault();next.focus();}else if((key==="ArrowDown"||key==="ArrowUp")&&this.moveBeyondDrawn(cell,key==="ArrowDown"?1:-1))event.preventDefault();return true;}
    if(key==="F2"){event.preventDefault();cell.click();return true;}
    if(key.length===1&&key!==" "){
      // Typing on a focused text-like cell starts editing with that character; letter shortcuts stay quiet here.
      event.preventDefault();
      const row=this.model.rows.find((r)=>r.id===this.model.idOf(cell.dataset.id)), column=this.model.board.columns.find((c)=>c.key===cell.dataset.field);
      if(row&&column&&column.type!=="checkbox"&&!this.view.isChoiceColumn(column))this.openCellEditor(cell.closest("td"),row,column,key);
      return true;
    }
    return false;
  }
  // ---- Quick create (New record). Like monday.com's "+ Add item": type a name, press Enter. The record is shown at once (the
  // usual optimistic change), the server assigns its Record ID and applies the columns' defaults, and the dialog waits for that
  // save: it closes when the record is stored, or stays open with the reason if it isn't (the change is rolled back, as for any
  // failed save). One submission at a time. The board keeps its scroll position (refreshBoard).
  showQuickCreate({group=""}={}){
    const m=this.model; if(!m.board||m.board.archived||m.screen!=="board")return;
    this.view.showQuickCreate(m,{group});
  }
  async submitQuickCreate(form){
    if(form.dataset.busy||this.busy)return;
    const m=this.model, say=(text)=>{const el=form.querySelector(".quick-create-error");if(el)el.textContent=text;};
    const name=String(form.elements.serial.value||"").trim();
    if(!name){say("Type a name for the record.");form.elements.serial.focus();return;}
    const record={serial:name};
    for(const c of m.quickCreateColumns){
      const value=String(form.elements[c.key]?.value??"").trim();
      if(!value){say(`${c.label} is required.`);form.elements[c.key]?.focus();return;}
      record[c.key]=m.isMultiColumn(c)?[value]:value;
    }
    // An earlier try of this dialog may have been stored since (the app sends it again by itself once it is back online): creating it
    // again would make two. Said once; after that the person decides.
    if(this.retrying||this.retrySending){say(form.refusedTries?.length?"JARC is sending this record again. Wait a moment, then check the board.":"JARC is sending an earlier change again. Wait a moment, then choose Create.");return;}
    const stored=(form.refusedTries||[]).map((id)=>m.rows.find((r)=>r.id===m.idOf(id))).find(Boolean);
    if(stored){form.refusedTries=[];say(`“${stored.serial}” has been created: JARC sent it again and it was saved. Close this window, or choose Create again to add another record.`);return;}
    const group=form.elements.group?.value||"";
    if(group&&m.activeGroups.includes(group)){record[m.groupField]=group;if(m.isGroupCollapsed?.(group))m.toggleGroupCollapsed(group,false);}
    const button=form.querySelector('[data-role="quick-create-submit"]');
    form.dataset.busy="1";form.setAttribute("aria-busy","true");say("");
    if(button){button.disabled=true;button.textContent="Creating…";}
    // busy (as in runBusy): a failed save then leaves this dialog open with the reason, instead of the usual rollback redraw
    // (onRollback), which would close it and lose what was typed. The row itself is shown at once, as for any edit.
    this.busy=true; let ok=false;
    let created=null; const boardId=m.board?.id;
    // Earlier tries of this dialog that were refused aren't offered under Review as unsaved records: what was typed is still here.
    const forgetTries=()=>{const tries=new Set((form.refusedTries||[]).map((id)=>`${boardId}|${id}|new`));if(tries.size&&this.keptEdits?.some((x)=>tries.has(x.id))){this.keptEdits=this.keptEdits.filter((x)=>!tries.has(x.id));this.saveFeedback();}};
    try{ created=m.upsert(record); const saving=m.lastSave; this.refreshBoard(); ok=await saving; }
    finally{ this.busy=false; }
    forgetTries();
    if(!ok){
      if(created)(form.refusedTries||=[]).push(String(created.id));
      // Rolled back by the model: show the board as it is again, and keep what was typed so it can be tried again.
      this.refreshBoard(); this.saveFeedback(); delete form.dataset.busy; form.removeAttribute("aria-busy");
      if(button){button.disabled=false;button.textContent="Create";}
      if(form.isConnected){say(m.failure?.unconfirmed&&m.storage?.unconfirmed?.create?"JARC couldn't confirm whether the record was created. Check whether it's on the board before creating it again, or it may be there twice.":`The record wasn't created. ${(m.saveError&&StorageError.describe(m.saveError)?.message)||"Check your connection and try again."}`);form.elements.serial.focus();}
      return;
    }
    if(form.isConnected)this.view.closeOverlay();
    const id=m.idOf(created.id), shown=m.visibleRows.some((r)=>r.id===id);
    // No redraw here: the row is already shown, its Record ID cell was patched in place when the server's ID arrived
    // (patchRecordIds), and closing the dialog runs the app's usual deferred refresh.
    if(shown){this.view.toast(`Created “${name}”`,{label:"Open",onClick:()=>{const row=m.rows.find((r)=>r.id===m.idOf(id));if(row)this.view.showRecordForm(m,row);}});}
    else this.view.toast(`Created “${name}”. The current search or filters hide it.`,{label:"Show",onClick:()=>{m.resetMainView();this.update();this.focusItem(m.idOf(id));}});
  }
  // Inline add: a temporary draft row. Nothing is stored until a non-empty name is entered.
  startInlineAdd(trigger){
    // Other required fields without a default: quick create asks for just those (in this group), not the full form.
    if(this.model.quickCreateColumns.length){this.showQuickCreate({group:trigger.dataset.group||""});return;}
    const quick=trigger.closest("tr"); quick.parentElement.querySelector(".draft-row")?.remove();
    quick.insertAdjacentHTML("beforebegin",this.view.draftRow(this.model,trigger.dataset.group||""));
    quick.previousElementSibling.querySelector("input").focus();
  }
  commitDraft(input,{again=false,next=false}={}){
    if(input.dataset.done)return; input.dataset.done="1";
    const tr=input.closest("tr"), name=input.value.trim(), group=tr?.dataset.group||"";
    if(!name){tr?.remove();return;}
    const record={serial:name}; if(group&&this.model.board.groups.includes(group))record[this.model.groupField]=group;
    const saved=this.model.upsert(record); this.refreshBoard();
    if(again){const trigger=this.root.querySelector(`.quick-add-row [data-action="inline-add"][data-group="${CSS.escape(group)}"]`);if(trigger)this.startInlineAdd(trigger);}
    else if(next){const first=this.cellButton(saved.id,"serial"),following=this.adjacentCell(first,"ArrowRight");(following||first)?.focus();}
  }
  draftKey(event){
    const input=event.target;
    if(event.key==="Escape"){event.preventDefault();input.dataset.done="1";const tr=input.closest("tr"),trigger=tr.nextElementSibling?.querySelector('[data-action="inline-add"]');tr.remove();trigger?.focus();}
    else if(event.key==="Enter"){event.preventDefault();this.commitDraft(input,{again:true});}
    else if(event.key==="Tab"&&!event.shiftKey){event.preventDefault();this.commitDraft(input,{next:true});}
  }
  // Sorting from the column menu reuses model.sortKey/sortDirection. It leaves the board's saved manual order intact.
  // Copies an identifier (never a secret); if the browser refuses, shows it so it can be copied by hand.
  async copyText(text,label){try{await navigator.clipboard.writeText(text);this.view.toast(`${label} copied`);}catch{this.view.showMessage(label,text);}}
  // ---- T3 Sort panel (AppView.showSort): a draft of up to four levels, anchored under Sort; the toolbar button toggles it.
  openSortPanel(target){
    const root=this.root.querySelector("#overlay-root"),button=this.root.querySelector(".board-tools [data-action=sort]");
    if(root?.dataset.open==="sort"){this.view.closeOverlay();button?.setAttribute("aria-expanded","false");return;}
    const m=this.model,levels=m.sortLevels,first=m.sortableColumns.find((c)=>c.key===(m.sortKey||m.sortColumn?.key))||m.sortableColumns[0];
    this.sortDraft=levels.length?levels.map((s)=>({...s})):first?[{key:first.key,dir:m.sortKey&&m.sortDirection==="desc"?"desc":"asc"}]:[];
    this.view.closeOverlay();this.view.showSort(m,this.sortDraft,{anchor:target?.isConnected&&!target.closest?.("#overlay-root")?target:button});
    const open=this.root.querySelector("#overlay-root");if(open)open.dataset.open="sort";button?.setAttribute("aria-expanded","true");
  }
  onSortPanel(action,target){
    const form=this.root.querySelector("#overlay-root .sort-panel"),m=this.model;
    const draft=this.sortDraft=form?this.view.readSortForm(form):(this.sortDraft||[]),i=Number(target.dataset.index);
    if(action==="sort-add-level"){const used=new Set(draft.map((s)=>s.key)),next=m.sortableColumns.find((c)=>!used.has(c.key));if(next&&draft.length<BoardModel.SORT_LEVELS)draft.push({key:next.key,dir:"asc"});}
    if(action==="sort-remove-level"&&draft[i])draft.splice(i,1);
    if(action==="sort-move-level"&&i>0&&draft[i])[draft[i-1],draft[i]]=[draft[i],draft[i-1]];
    if(action==="sort-clear"){m.setSortLevels([]);this.view.closeOverlay();this.update();this.view.toast("Sort cleared");return;}
    if(action==="sort-save"){const done=m.setSortLevels(draft);if(done.error){this.view.showSort(m,draft,{error:done.error});return;}this.view.closeOverlay();this.update();if(m.saveViewSort())this.view.toast(m.viewChanged?"Sort saved to this view. Its other changes aren't saved yet.":"Sort saved to this view");return;}
    this.view.showSort(m,draft);
    const focus=action==="sort-add-level"?form?.querySelector(".sort-level:last-child select"):form?.querySelector('[data-action="sort-add-level"]');focus?.focus?.();
  }
  applySortDraft(form){
    const m=this.model,draft=this.view.readSortForm(form),done=m.setSortLevels(draft);
    if(done.error){this.view.showSort(m,draft,{error:done.error});return;}
    this.view.closeOverlay();this.root.querySelector(".board-tools [data-action=sort]")?.setAttribute("aria-expanded","false");this.update();
    if(done.changed){const label=(s)=>`${m.board.columns.find((c)=>c.key===s.key)?.label||s.key} ${s.dir==="asc"?"↑":"↓"}`;this.view.toast(draft.length?`Sorted by ${draft.map(label).join(", then ")}`:"Sort cleared");}
  }
  applySort(key,direction){
    if(key&&this.model.mirrorQueryOff?.(this.model.board.columns.find((c)=>c.key===key))){this.view.toast("Mirror columns can't be sorted");return;}
    this.model.sortKey=key; this.model.sortDirection=direction||"desc";
    this.model.manualSort=key?false:Boolean(this.model.board.manualOrder);
    this.view.closeOverlay(); this.update();
  }
  // Drag a column header to reorder (mouse/pen). Touch and keyboard use Move left / Move right in the column menu.
  startColumnDrag(event){
    const th=event.target.closest('.editable-table th.is-movable[data-column-key]');
    if(!th||event.button!==0||event.pointerType==="touch"||event.target.closest("button,input,a"))return;
    const key=th.dataset.columnKey, table=th.closest("table"), wrap=table.closest(".table-wrap"), startX=event.clientX, startY=event.clientY;
    let active=false,ghost=null,target=null,position="before";
    const clear=()=>table.querySelectorAll(".col-drop-before,.col-drop-after").forEach((h)=>h.classList.remove("col-drop-before","col-drop-after"));
    const move=(e)=>{
      if(e.pointerId!==event.pointerId)return;
      if(!active&&Math.hypot(e.clientX-startX,e.clientY-startY)<6)return;
      e.preventDefault();
      if(!active){active=true;th.classList.add("col-dragging");document.body.classList.add("is-col-dragging");ghost=document.createElement("div");ghost.className="row-drag-preview";ghost.textContent=th.querySelector(".column-label")?.textContent||"Column";document.body.append(ghost);}
      ghost.style.left=Math.max(8,Math.min(e.clientX+14,innerWidth-250))+"px";ghost.style.top=Math.max(8,Math.min(e.clientY+12,innerHeight-50))+"px";
      clear();target=null;
      const bounds=wrap.getBoundingClientRect(); if(e.clientX>bounds.right-40)wrap.scrollLeft+=14; else if(e.clientX<bounds.left+40)wrap.scrollLeft-=14;
      const over=document.elementFromPoint(e.clientX,e.clientY)?.closest("th[data-column-key]");
      if(!over||over.closest("table")!==table||over===th)return;
      const r=over.getBoundingClientRect(); position=over.dataset.columnKey==="serial"||e.clientX>=r.left+r.width/2?"after":"before";
      target=over.dataset.columnKey; over.classList.add("col-drop-"+position);
    };
    const cleanup=()=>{clear();th.classList.remove("col-dragging");document.body.classList.remove("is-col-dragging");ghost?.remove();document.removeEventListener("pointermove",move);document.removeEventListener("pointerup",up);document.removeEventListener("pointercancel",cleanup);document.removeEventListener("keydown",onKey,true);};
    const onKey=(e)=>{if(e.key==="Escape"){e.preventDefault();e.stopPropagation();cleanup();}};
    const up=(e)=>{if(e.pointerId!==event.pointerId)return;const go=active&&target;cleanup();if(go&&this.model.moveColumnTo(key,target,position)){this.update();this.view.toast("Column moved",true);}};
    document.addEventListener("pointermove",move,{passive:false});document.addEventListener("pointerup",up);document.addEventListener("pointercancel",cleanup);document.addEventListener("keydown",onKey,true);
  }
  selectOverlayInput(selector){requestAnimationFrame(()=>{const input=this.root.querySelector(`#overlay-root ${selector}`);input?.focus();input?.select();});}
  // ---- Column System C1: Add Column picker (ColumnPicker.js). It opens under the header's "+" (from the Column manager,
  // the empty-board link or Ctrl+Shift+C too), or next to a column for "Add column to the right" (insertAfter).
  openColumnPicker(trigger,{insertAfter=""}={}){
    const picker=this.view.columnPicker; if(!this.model.board)return;
    if(!picker){this.view.showAddColumn(this.model);return;}
    const plus=this.root.querySelector('.editable-table thead [data-action="add-column"]');
    const anchor=insertAfter?(trigger||plus):(trigger?.closest?.(".editable-table thead")?trigger:plus)||null;
    this.lastTrigger=anchor;
    this.togglePanel(`column-picker-${insertAfter}`,()=>picker.open(this.model,{anchor,insertAfter}));
  }
  // One click: today's create call (BoardModel.addColumn → POST /boards/:id/columns, with its index when placed to the
  // right), shown once the server has it; then the new header's name is ready to type over. Connect and Mirror first ask
  // for their link (the existing setup step).
  createColumnFromPicker(id,button){
    const picker=this.view.columnPicker; if(!picker?.isOpen())return;
    const insertAfter=picker.state.insertAfter||"", d=window.ColumnTypes?.get?.(id)||{id,label:this.model.columnType(id)?.label||id}, type=picker.typeOf(d);
    if(!this.model.columnType(type))return;
    if(picker.needsSetup(d)){picker.close();this.view.showColumnNameStep(this.model,type,{insertAfter});this.selectOverlayInput('[name="label"]');return;}
    const name=picker.nameFor(this.model,d), payload=d.createPayload?{...d.createPayload(name)}:{label:name,type};
    let column=null;
    this.runBusy(button,()=>{column=this.model.addColumn(payload);if(!column)return false;if(insertAfter)this.placeNewColumn(column,insertAfter);},()=>{
      picker.remember(this.model,id);picker.close();this.view.closeOverlay();this.update();
      // After any refresh that waited for the picker to close (closeOverlay runs it as a microtask), so it isn't redrawn away.
      this.view.toast(`${column.label} column added`,true);requestAnimationFrame(()=>this.startInlineRename(column.key));
    });
  }
  // A column just added (at the end) goes right after afterKey: in the board's order (the create request carries that
  // index), and in the open view's own order when it has one.
  placeNewColumn(column,afterKey){
    const cols=this.model.board.columns, from=cols.indexOf(column); if(from<0||!cols.some((c)=>c.key===afterKey))return;
    cols.splice(from,1); cols.splice(Math.max(1,cols.findIndex((c)=>c.key===afterKey)+1),0,column);
    if(this.model.activeView&&Array.isArray(this.model.viewOrder)){const order=this.model.viewOrder.filter((k)=>k!==column.key),i=order.indexOf(afterKey);order.splice(i<0?order.length:i+1,0,column.key);this.model.viewOrder=order;}
  }
  // The new column's name, edited in its header: Enter or leaving the field saves (renameColumn, with Undo); Escape keeps
  // the name it was created with (the column already exists).
  startInlineRename(key){
    const th=this.root.querySelector(`.editable-table thead th[data-column-key="${CSS.escape(key)}"]`), column=this.model.board?.columns.find((c)=>c.key===key), label=th?.querySelector(".column-label");
    if(!th||!column||!label)return false;
    th.scrollIntoView({block:"nearest",inline:"nearest"});
    const input=document.createElement("input");
    input.type="text";input.className="column-rename-input";input.value=column.label;input.maxLength=50;input.autocomplete="off";input.spellcheck=false;input.dataset.role="column-inline-rename";
    input.setAttribute("aria-label",`Name the new ${this.model.columnType(column.type)?.label||""} column. Enter saves; Escape keeps “${column.label}”.`);
    label.replaceWith(input);th.classList.add("is-renaming");
    let done=false;
    const finish=(save)=>{
      if(done)return;done=true;
      const value=input.value.trim().slice(0,50), live=this.model.board?.columns.find((c)=>c.key===key), changed=Boolean(save&&value&&live&&value!==live.label);
      if(changed)this.model.renameColumn(key,value);
      this.update();
      this.root.querySelector(`.editable-table thead th[data-column-key="${CSS.escape(key)}"] .column-menu-button`)?.focus({preventScroll:true});
      if(changed)this.view.toast(`Column renamed to ${value}`,true);
    };
    input.addEventListener("keydown",(e)=>{if(e.isComposing)return;if(e.key==="Enter"){e.preventDefault();e.stopPropagation();finish(true);}else if(e.key==="Escape"){e.preventDefault();e.stopPropagation();finish(false);}else e.stopPropagation();});
    input.addEventListener("blur",()=>finish(true));
    for(const type of ["pointerdown","click","dblclick"])input.addEventListener(type,(e)=>e.stopPropagation());
    input.focus({preventScroll:true});input.select();
    return true;
  }
  // Change a column's type. With the JARC server, the whole board is checked first (POST …/type?dryRun=true) and ITS
  // counts are used, never a count of the loaded rows. A conversion that would lose or garble values is refused: a
  // dialog gives the counts by reason and masked examples, with no convert button. A lossless one gets a simple confirm
  // (when there are values) and Undo. Browser storage (no server) holds every record, so its local count stays as before.
  changeColumnType(key,type,confirmed=false,button=null){
    const column=this.model.board.columns.find((c)=>c.key===key), meta=this.model.columnType(type); if(!column||!meta)return;
    if(column.key==="serial"){this.view.showMessage("Type not changed","The primary column always stays text.");return;}
    const server=typeof this.model.storage?.adapter?.previewColumnType==="function";
    if(server&&!confirmed){this.checkColumnType(column,type,meta,button);return;}
    const impact=server?0:this.model.typeChangeImpact(key,type);
    if(impact&&!confirmed){this.view.showConfirm(`Change "${column.label}" to ${meta.label}?`,`${impact} record${impact===1?" has a value":"s have values"} that can't be stored as ${meta.label}. ${impact===1?"It":"They"} will be cleared. You can undo this right afterwards.`,"confirm-change-type",`${key}|${type}`,"Change type");return;}
    this.convertColumnType(column,type,meta,button);
  }
  convertColumnType(column,type,meta,button){
    const label=column.label, server=typeof this.model.storage?.adapter?.previewColumnType==="function"; let result;
    this.conversionContext={column:label,target:meta.label,key:column.key,type};
    this.runBusy(button,()=>{result=this.model.changeColumnType(column.key,type);},()=>{this.view.closeOverlay();this.update();
    // The local "cleared" count covers loaded rows only; with the server a conversion that clears values is refused.
    if(result)this.view.toast(`${label} is now ${meta.label}${!server&&result.cleared?` · ${result.cleared} value${result.cleared===1?"":"s"} cleared`:""}`,true);});
  }
  // The server's dry run for a type change, then the matching dialog. Nothing changes until the person confirms.
  async checkColumnType(column,type,meta,button){
    if(this.busy||this.checkingType)return;
    // The server's conversion engine (switch on): full-board preview, background job with progress, cancel and 7-day undo. A board not listed for conversions (plan 21 §3) keeps the S0-A path below.
    if(this.conversionPanel?.available()&&this.conversionPanel.engineFor(this.model.board.id)!==false){this.conversionPanel.open(column,type,false,button);return;}
    const boardId=this.model.board.id, payload=`${column.key}|${type}`, n=(v)=>Number(v||0).toLocaleString();
    this.checkingType=true; this.view.clearDialogError(); this.view.setBusy(button,true);
    let impact=null,failure=null;
    try{ await this.model.whenSaved?.(); impact=await this.model.storage.adapter.previewColumnType(boardId,column.key,type,{multiple:false}); }
    catch(error){ failure=error; }
    finally{ this.checkingType=false; this.view.setBusy(button,false); }
    if(this.model.board?.id!==boardId)return; // the person opened another board meanwhile
    column=this.model.board.columns.find((c)=>c.key===column.key); if(!column)return; // the column was deleted meanwhile
    if(failure){
      const C=StorageError.CODES, code=failure?.code;
      const text=code===C.CONFLICT?"This board was just changed by someone else. JARC is loading the latest version; try again in a moment."
        :code===C.FORBIDDEN||code===C.UNAUTHENTICATED||code===C.NOT_FOUND?StorageError.describe(code).message
        :code===C.OFFLINE?"Can't reach the JARC server, so the column's values couldn't be checked."
        :"JARC couldn't check this column's values just now.";
      if(code===C.CONFLICT)window.dispatchEvent(new CustomEvent("jarc-board-revalidate",{detail:{boardId}}));
      this.view.showConversionCheckFailed({column:column.label,target:meta.label,text,key:column.key,type,retry:![C.FORBIDDEN,C.UNAUTHENTICATED,C.NOT_FOUND].includes(code)});
      return;
    }
    if(impact.refused){this.view.showConversionRefused({column:column.label,target:meta.label,details:impact});return;}
    if(impact.legacy){ // an older server: only the whole-board count of values it would clear
      if(impact.affected){const k=impact.affected;this.view.showConfirm(`Change "${column.label}" to ${meta.label}?`,`${n(k)} record${k===1?" on this board has a value":"s on this board have values"} that can't be stored as ${meta.label}. ${k===1?"It":"They"} will be cleared. You can undo this right afterwards.`,"confirm-change-type",payload,"Change type");return;}
      this.convertColumnType(column,type,meta,button); return;
    }
    if(!impact.populated){this.convertColumnType(column,type,meta,button);return;} // no values: nothing to convert or lose
    const total=impact.total??impact.populated, p=impact.populated;
    this.view.showConfirm(`Change "${column.label}" to ${meta.label}?`,`Checked all ${n(total)} record${total===1?"":"s"} on this board. ${p===1?"The 1 value":`All ${n(p)} values`} can be stored as ${meta.label}, so nothing will be lost. You can undo this right afterwards.`,"confirm-change-type",payload,"Change type");
  }
  // Dropdown several values → one, with the server: its dry run over every record. Any cell with several values is
  // refused (truncatedMulti, nothing dropped); otherwise the change is made at once, with Undo.
  async checkSingleValue(column,button){
    if(this.busy||this.checkingType)return;
    const boardId=this.model.board.id, target="one value per cell";
    this.checkingType=true; this.view.setBusy(button,true);
    let impact=null,failure=null;
    try{ await this.model.whenSaved?.(); impact=await this.model.storage.adapter.previewColumnType(boardId,column.key,"dropdown",{multiple:false}); }
    catch(error){ failure=error; }
    finally{ this.checkingType=false; this.view.setBusy(button,false); }
    if(this.model.board?.id!==boardId)return;
    column=this.model.board.columns.find((c)=>c.key===column.key); if(!column?.multiple)return;
    if(failure){const C=StorageError.CODES;if(failure?.code===C.CONFLICT)window.dispatchEvent(new CustomEvent("jarc-board-revalidate",{detail:{boardId}}));this.view.showMessage("Column not changed",`${failure?.code===C.CONFLICT?"This board was just changed by someone else. Try again in a moment.":"JARC couldn't check this column's values just now. Try again in a moment."} Your data has not been changed.`);return;}
    if(impact.refused){this.view.showConversionRefused({column:column.label,target,details:impact});return;}
    if(impact.legacy&&impact.affected){this.view.showConfirm(`Allow one value in ${column.label}?`,`${Number(impact.affected).toLocaleString()} record${impact.affected===1?" on this board has":"s on this board have"} several values. Each will keep only its first value.`,"confirm-column-single",column.key,"Keep first values");return;}
    this.conversionContext={column:column.label,target};
    this.runBusy(button,()=>this.model.setColumnMultiple(column.key,false)?undefined:false,()=>{this.view.closeOverlay();this.update();this.view.toast(`${column.label} allows one value`);});
  }
  // What the server expects for each validated type (shown when it refuses a value).
  typedValidationMessage(type){return {link:"Links must start with http://, https://, mailto: or tel: (for example https://example.com).",email:"Enter a valid email address.",phone:"Enter a valid phone number."}[type]||"";}
  // The server's reason for a refused link / email / phone value (StorageError.valueDetails) → "<Column> not saved: …".
  // fallback: { type, label } of the field just edited, when the server named no field.
  valueRefusalMessage(details,fallback=null){
    if(!details?.reason)return "";
    const column=details.field?this.model.board?.columns.find((c)=>c.key===details.field):null, type=column?.type||fallback?.type, label=column?.label||fallback?.label||"The value";
    const text={scheme:this.typedValidationMessage("link"),"invalid-url":this.typedValidationMessage("link"),"invalid-email":this.typedValidationMessage("email"),"invalid-phone":this.typedValidationMessage("phone"),"control-characters":"Remove tabs, line breaks and other control characters.","too-long":"This value is too long.",type:this.typedValidationMessage(type)||"This value doesn't fit the column's type."}[details.reason];
    return text?`${label} not saved: ${text}`:"";
  }
  // The record form: a type-specific message if the server refuses the link / email / phone values it sends.
  typedValidationHint(data){
    const fields=this.model.board.columns.filter((c)=>["link","email","phone"].includes(c.type)&&c.key in data&&String(data[c.key]??"").trim());
    if(!fields.length)return "";
    const bad=fields.find((c)=>!this.view.safeHref(data[c.key],c.type))||(fields.length===1?fields[0]:null);
    return bad?`${bad.label} not saved: ${this.typedValidationMessage(bad.type)}`:"";
  }
  // Save edited options. Removing options that records still use needs confirmation; renames carry values along.
  applyColumnOptions(confirmed=false,button=null){
    const pending=this.pendingOptions; if(!pending)return;
    const plan=this.model.optionsEditPlan(pending.key,pending.items);
    if(!plan||!plan.options.length){this.view.showMessage("Options not saved","Keep at least one option.");return;}
    if(plan.affected&&!confirmed){const used=plan.removed.filter((o)=>this.model.rows.some((r)=>r[pending.key]===o));this.view.showConfirm("Remove options in use?",`${plan.affected} record${plan.affected===1?" uses":"s use"} ${used.length===1?`"${used[0]}"`:"the removed options"}. Those values will be cleared. You can undo this right afterwards.`,"confirm-column-options","","Remove options");return;}
    let result; this.runBusy(button,()=>{result=this.model.editColumnOptions(pending.key,pending.items);},()=>{this.pendingOptions=null;this.view.closeOverlay();this.update();
    if(result)this.view.toast(`Options updated${result.cleared?` · ${result.cleared} value${result.cleared===1?"":"s"} cleared`:""}`,true);});
  }
}
// Startup recovery screen: shown when stored data can't be loaded. Nothing is deleted automatically; "Try again"
// re-runs loading in place.
function renderStartupRecovery(root, error, onRetry) {

  let raw=null; try { raw=window.jarcStorage.readRawState(); } catch {}
  root.innerHTML='<main class="startup-error" role="alert"><h1>JARC couldn\'t open your saved data</h1><p class="startup-error-message"></p><p>Nothing has been deleted. Download a copy of the stored data before trying anything else.</p><div class="startup-error-actions"><button type="button" class="button primary" data-recover="download">Download stored data</button><button type="button" class="button secondary" data-recover="reload">Try again</button><button type="button" class="button danger" data-recover="reset">Clear stored data…</button></div></main>';
  root.querySelector(".startup-error-message").textContent=error instanceof StorageError?error.message:"Something went wrong while loading JARC.";
  if(!raw)root.querySelector('[data-recover="download"]').disabled=true;
  if(["api","resource"].includes(window.jarcStorage?.adapter?.mode)){ // server data: nothing to download or clear from this browser
    root.querySelector("h1").textContent="JARC couldn't load your workspace";
    root.querySelector(".startup-error-message+p").textContent="Your data on the server has not been changed.";
    root.querySelectorAll('[data-recover="download"],[data-recover="reset"]').forEach((button)=>button.remove());
  }
  root.onclick=(event)=>{
    const action=event.target.closest("[data-recover]")?.dataset.recover;
    if(action==="download"&&raw){const url=URL.createObjectURL(new Blob([raw],{type:"application/json"})),link=document.createElement("a");link.href=url;link.download="jarc-stored-data-"+new Date().toISOString().slice(0,10)+".json";link.click();setTimeout(()=>URL.revokeObjectURL(url),500);}
    if(action==="reload")onRetry();
    if(action==="reset"&&confirm("Permanently delete the stored JARC data in this browser? Download it first if you might need it."))try{window.jarcStorage.clearState();location.reload();}catch{}
  };
}
try { new AppController(document.querySelector("#app")); } catch(error) { renderStartupRecovery(document.querySelector("#app"), error, () => location.reload()); }
