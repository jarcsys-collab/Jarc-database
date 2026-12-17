// Import limits (Stage 5). Generous for real boards, but they keep a single import from filling this browser's storage.
const IMPORT_LIMITS = Object.freeze({ rows: 5000, fields: 200, cellLength: 10000 });
// The shared column type registry (site/assets/ColumnTypes.js, Column R0), or null where it isn't loaded (tests that load
// this file alone): each use below keeps today's identical inline list as the fallback (tests/column-types-registry.test.js).
const columnRegistry = () => { try { return (typeof ColumnTypes !== "undefined" && ColumnTypes) || (typeof window !== "undefined" && window.ColumnTypes) || null; } catch { return null; } };

class BoardModel {
  static SELECT_ALL_LIMIT = 5000; // the most one select-all takes, which is what one batch request can change together (AppView names it on the checkbox)
  // The constructor builds configuration and a default (empty-storage) state synchronously. Stored data is loaded by
  // `await model.init()` (Stage 8), so the same model works with a network adapter later.
  constructor(storage = window.jarcStorage) {
    this.storage = storage; // StorageService (Stage 6): the only path to persistence
    this.defaultColumns = [
      { key: "serial", label: "Record / Serial", type: "text", required: true },
      { key: "group", label: "Group", type: "group" },
      { key: "owner", label: "Owner", type: "owner" },
      { key: "received", label: "Date received", type: "date" },
      { key: "invoice", label: "RR / Invoice", type: "text" },
      { key: "invoiceDate", label: "Invoice date", type: "date" },
      { key: "dueDate", label: "Due date", type: "date" },
      { key: "status", label: "Status", type: "status" },
      { key: "priority", label: "Priority", type: "priority" },
      { key: "notes", label: "Updates / Notes", type: "text" }
    ];
    // Supported column types. category/description drive the Add column chooser. From the registry when it is loaded.
    this.columnTypes = columnRegistry()?.chooserEntries() || [
      { type: "text", label: "Text", category: "Basic", description: "Names, notes and short values" },
      { type: "number", label: "Number", category: "Basic", description: "Quantities, amounts and scores" },
      { type: "status", label: "Status", category: "Selection", description: "Track progress with labelled stages" },
      { type: "dropdown", label: "Dropdown", category: "Selection", description: "Pick one or several values from your own list" },
      { type: "checkbox", label: "Checkbox", category: "Selection", description: "Yes or no, done or not done" },
      { type: "priority", label: "Priority", category: "Selection", description: "Low, medium, high or critical" },
      { type: "owner", label: "People", category: "People", description: "Assign one or more colleagues" },
      { type: "date", label: "Date", category: "Dates", description: "Deadlines, milestones and events" },
      { type: "email", label: "Email", category: "Contact", description: "Email addresses" },
      { type: "phone", label: "Phone", category: "Contact", description: "Phone numbers" },
      { type: "link", label: "Link", category: "Contact", description: "Web addresses" },
      { type: "group", label: "Group", category: "Organization", description: "Sort records into this board's groups" },
      { type: "files", label: "Files", category: "Files", description: "PDFs and photos (JPEG, PNG, WebP), up to 10 MB each" },
      { type: "connect", label: "Connect boards", category: "Boards", description: "Link records of another board (nothing is copied)" },
      { type: "mirror", label: "Mirror", category: "Boards", description: "Show a column of the linked records, read-only" }
    ];
    // Files columns (resource mode): attachment metadata by ID, and the boards whose attachments are loaded.
    this.attachments = new Map(); this.attachmentIndex = null; this.attachmentBoards = new Set();
    // Boards whose attachments are loading, or failed to load (shown in Files cells and the Files panel).
    this.attachmentLoading = new Set(); this.attachmentErrors = new Set(); this.attachmentIncomplete = new Set(); // O-2: boards whose file list was cut off
    // When each record's files were last known to be current (newer than any board-wide list fetched before it).
    this.attachmentStamps = new Map();
    // People columns: user references ("user:<id>") → { displayName, email, isYou }, from the server's directory.
    this.people = new Map(); this.me = null; this.peopleLoaded = false;
    // Resource mode: the shared activity log (who changed what), newest first; null until loaded.
    this.feed = null; this.feedSeenAt = "";
    this.query = "";
    this.status = "All";
    this.sortDirection = "desc"; this.sortKey = ""; this.quickFilter = "all"; this.columnFilter = null;
    this.grouped = false;
    // View-level Group by (presentation only): "" shows the board's own groups; a column key groups this view by
    // that column's values without changing any record. personFilter: one person's records ("user:…" or a name).
    this.groupBy = ""; this.personFilter = "";
    this.commentCounts = {}; // recordId → number of updates (resource mode; refreshed live)
    this.selected = new Set();
    this.history = [];
    this.activeSavedViewId = null;
    this.showArchived = false;
    this.pendingSaves = 0; this.dataSaves = 0; this.lastSave = Promise.resolve(true); this.failure = null; this.collecting = null;
    this.idAliases = new Map(); // temporary client IDs → server IDs (resource mode), so stale references still resolve
    this.boardLoading = {};     // boardId → "loading" | "error" while records are fetched (resource mode)
    this.applyState({});
    this.markPersisted();
  }

  // Loads stored data (asynchronously) and adopts it. Throws StorageError; the controller shows the recovery screen.
  // prefetch: false when the page opens at a board link — that board loads instead, without waiting behind the last one used.
  async init({ prefetch = true } = {}) {
    const { data, user } = await this.storage.loadState();
    this.applyState({ ...(user || {}), ...(data || {}) });
    this.markPersisted();
    if (this.board && prefetch) this.ensureBoardRecords(this.board.id); // resource mode loads records per board
    return this;
  }

  // Record and saved-view IDs: numbers in local mode, server ID strings (24 hex characters) in resource mode. Values
  // arriving from the page (data attributes) are strings, so they are normalised here, and temporary IDs that have
  // since been replaced by server IDs still resolve.
  idOf(value) {
    if (value === null || value === undefined || value === "") return value;
    const text = String(value);
    if (this.idAliases.has(text)) return this.latestId(text); // a record created again by undo has had several
    if (typeof value === "number") return value;
    return /^\d{1,17}$/.test(text) ? Number(text) : text;
  }

  // Applies loaded (or default) shared data and per-user state, filling defaults for anything missing.
  applyState(saved) {
    this.workspaces = saved.workspaces || this.defaultWorkspaces();
    this.normalizeBoards();
    this.currentWorkspaceId = saved.currentWorkspaceId || "engineering";
    this.currentBoardId = saved.currentBoardId || "medtek";
    this.screen = saved.screen || "home";
    this.currentView = saved.currentView || "table";
    this.manualSort = Boolean(this.board?.manualOrder);
    // Appearance defaults: JARC Default — Light, JARC Teal, comfortable (Phase 9C; appearanceVersion 2). A theme
    // saved by an earlier version is kept as the person left it; only the old built-in accent value moves to JARC Teal.
    this.settings = BoardModel.migrateAppearance({ theme: "light", palette: "default", density: "comfortable", accentColor: BoardModel.JARC_TEAL, fontSize: "normal", highContrast: false, reduceMotion: false, stickyFirstColumn: true, showInvoiceDate: true, showOwner: true, showPriority: true, showBoardCounts: true, showIcons: true, dateFormat: "DD/MM/YYYY", language: "English", autosave: true, settingsSection: "appearance", ...(saved.settings || {}) });
    this.profile = { name: "medtek", email: "", role: "Workspace admin", initials: "M", avatar: "", color: "#0f9489", startScreen: "Home", ...(saved.profile || {}) };
    this.notifications = saved.notifications || [];
    this.collapsedGroups = saved.collapsedGroups && typeof saved.collapsedGroups === "object" ? saved.collapsedGroups : {}; // boardId → [group names]
    this.members = saved.members || [{id:"member-admin",name:this.profile.name,email:this.profile.email||"",role:"Owner",status:"Active"}];
    this.recentBoards = saved.recentBoards || []; this.recentRecords = saved.recentRecords || []; this.recentCommands = saved.recentCommands || [];
    this.feedSeenAt = typeof saved.feedSeenAt === "string" ? saved.feedSeenAt : "";
    if (this.profile.startScreen === "Home") this.screen = "home";
    if (this.profile.startScreen === "My work") this.screen = "mywork";
  }

  defaultWorkspaces() {
    return [
      { id: "engineering", name: "Engineering", color: "#2f81f7", boards: [
        { id: "new-project", name: "New project", icon: "D", records: [], activity: [] },
        { id: "resource", name: "Resource planning", icon: "D", records: [], activity: [] },
        { id: "it-luzon", name: "IT LUZON", icon: "D", records: [], activity: [] },
        { id: "medtek", name: "Jarc Database", icon: "D", records: [], activity: [] },
        { id: "service", name: "Service Ticket Command", icon: "D", records: [], activity: [] },
        { id: "installation", name: "Installation ticket", icon: "D", records: [], activity: [] }
      ]},
      { id: "operations", name: "Operations", color: "#18b8aa", boards: [
        { id: "ops-intake", name: "Operations intake", icon: "D", records: [], activity: [] },
        { id: "ops-tracker", name: "Delivery tracker", icon: "D", records: [], activity: [] }
      ]}
    ];
  }

  // What gets persisted, split into shared application data and per-user state (see StorageService).
  toStorageState() {
    return {
      data: { workspaces: this.workspaces, members: this.members },
      user: { currentWorkspaceId: this.currentWorkspaceId, currentBoardId: this.currentBoardId, currentView: this.currentView, screen: this.screen, settings: this.settings, profile: this.profile, notifications: this.notifications, recentBoards: this.recentBoards, recentRecords: this.recentRecords, recentCommands: this.recentCommands, feedSeenAt: this.feedSeenAt, collapsedGroups: this.collapsedGroups }
    };
  }

  // Every change is committed as a named operation (createRecord, updateColumns, ...). Operations change the model in
  // memory first (that is the optimistic state the UI shows) and return their usual value; save() persists
  // asynchronously and returns a Promise<boolean>. The local adapter saves the whole state; a future API adapter can
  // send just that operation. saveError holds a StorageError code.
  //
  // Rollback: the model remembers the last state that was saved successfully (data, user state and undo history).
  // If a save fails, it returns to exactly that state — so a change that was never saved leaves no undo entry —
  // and keeps the attempted state so a user-triggered Retry can apply and save it again.
  save(change = { op: "saveState" }) {
    if (this.collecting) { this.collecting.push(change); return Promise.resolve(true); } // inside applyAfterSave
    // An app module opened from its own link before JARC's data loaded (AppController.startShellOnly): this model holds no
    // workspaces, so saving now would overwrite the person's stored per-user state. Kept in memory; saved after loadJarc.
    // The latest per-person values are kept so loadJarc can put them back over the state it reads (a theme picked meanwhile).
    if (this.shellOnly) { this.shellDirty = true; this.shellKeep = JSON.parse(JSON.stringify({ settings: this.settings, profile: this.profile, notifications: this.notifications, feedSeenAt: this.feedSeenAt })); return Promise.resolve(true); }
    if (change.op !== "updateUserState") this.scheduleViewCount();
    const state = this.toStorageState(), text = JSON.stringify(state), history = this.history.slice(), loadsBefore = this.loadSeq || 0, clearsBefore = this.undoClears || 0;
    this.pendingSaves += 1; this.saveState = "saving"; this.countDataSave(change);
    window.dispatchEvent(new CustomEvent("jarc-save", {detail:"saving"}));
    const shared = BoardModel.changesData(change); if (shared) this.pendingData = (this.pendingData || 0) + 1; // see retryFailedSave
    const rolledBefore = this.rollbacks || 0; if (shared) this.lastDataChange = change;
    const done = this.storage.commit(change, state).then((result) => {
      this.pendingSaves -= 1; if (shared) this.pendingData -= 1;
      change = this.withLatestIds(change); // a new record may have got its server ID while this save waited
      if (result.ok) {
        // Records loaded while this save ran (a board's records, a page of a large board) were added to the last saved
        // state then, but not to the state this save started from: add them again, or a later refused save would roll
        // the board back to its rows before loading — every loaded row vanished until a reload. The same for server IDs that
        // arrived meanwhile (applyReconcile): a rollback to a temporary ID left a row whose later edits were silently ignored.
        // Undo cleared after this save started (a colleague's change came in): the history it took then isn't kept.
        this.persisted = this.withLoadsSince(loadsBefore, { text, history: (this.undoClears || 0) === clearsBefore ? history : [] });
        if (!this.pendingSaves) this.loadLog = [];
        this.applyReconcile(result.reconcile);
        // A newer successful save supersedes an earlier failure: the failed change stays rolled back (the user saw it
        // revert) and Retry is no longer offered, so it can never overwrite these newer, saved edits.
        // O-1: what that failure typed is copied to the kept list (never saved again by itself), unless this save stored it.
        this.saveState = this.pendingSaves ? "saving" : "saved"; this.saveError = "";
        this.supersedeFailure(text, [change]);
        if (!this.pendingSaves) window.dispatchEvent(new CustomEvent("jarc-save", {detail:this.saveState}));
        return true;
      }
      if (!this.pendingSaves) this.loadLog = [];
      // Cancelled (never sent) because the save before it was refused, which rolled this change back with it (rollback, applyAfterSave).
      // If nothing did, it would stay on screen as if saved: it goes back now and waits for Retry.
      const queued = result.code === StorageError.CODES.CANCELLED && shared && (this.rollbacks || 0) === rolledBefore;
      if (result.code !== StorageError.CODES.CANCELLED || queued) this.rollback(change, result);
      // Cancelled with the conflict before it, which left nothing to retry: no save is running any more.
      else if (!this.pendingSaves && !this.failure && this.saveState === "saving") { this.saveState = "saved"; window.dispatchEvent(new CustomEvent("jarc-save", {detail:"saved"})); }
      return false;
    });
    this.lastSave = done;
    return done;
  }
  // Saves that change shared data, counted (AppController.processRemote: an answer fetched before one may predate it).
  // Per-user state never reaches the server (ResourceApiAdapter.USER_ONLY_OPS), so it never makes an answer stale.
  countDataSave(change) { if (BoardModel.changesData(change)) this.dataSaves += 1; }
  static changesData(change) { return !(change.ops || [change.op]).every((op) => op === "updateUserState" || op === "updateMembers"); }
  // A newer change was saved: an earlier failure is no longer offered for Retry (it holds the older state, which would take the newer
  // change back); the cell values it typed go to the kept list, unless this save stored them (text) or typed those cells again.
  supersedeFailure(text, changes) {
    const failure = this.failure; this.failure = null; if (!failure) return;
    const reason = changes.map((c) => c.reason).find((r) => r === "undo" || r === "redo") || "superseded";
    const kept = this.keptCellsOf(failure, { against: text, reason }).filter((e) => !changes.some((c) => BoardModel.touchesCell(c, e)));
    if (kept.length) window.dispatchEvent(new CustomEvent("jarc-kept-edits", { detail: { entries: kept } }));
  }
  markPersisted() { this.persisted = { text: JSON.stringify(this.toStorageState()), history: this.history.slice() }; this.failure = null; }
  // Replaces shared data and per-user state from a serialized storage state, keeping view-only state (search, filters).
  adoptState(text) {
    const { data, user } = JSON.parse(text);
    this.workspaces = data.workspaces; this.members = data.members; Object.assign(this, user);
    this.normalizeBoards();
    this.manualSort = Boolean(this.board?.manualOrder);
    const ids = new Set(this.rows.map((row) => row.id)); [...this.selected].forEach((id) => { if (!ids.has(id)) this.selected.delete(id); });
  }
  // Live updates: someone else's saved change (already read from the server) becomes part of every copy of the state.
  // Undo history is cleared when that happens — an older snapshot restored later would quietly undo their change.
  applyRemote(reconcile) {
    if (!reconcile || reconcile.empty) return false;
    const held = this.failure, saved = this.persisted?.text;
    this.applyReconcile(reconcile);
    this.releaseReplacedCells(held, saved);
    this.invalidateRelated(); // a live change (here or on a linked board): mirror values are asked for again on the next draw
    this.clearUndoForRemote();
    return true;
  }
  // Every copy of the undo history goes: the live one, the one kept with the last saved state (a later failed save's rollback
  // restores it) and a failed save's (Retry restores it). A save already running stores no history when it succeeds (save()).
  clearUndoForRemote() {
    const had = this.history.length || this.future?.length || this.persisted?.history?.length || this.failure?.history?.length;
    this.history = []; this.future = []; this.linkedCells = []; this.undoClears = (this.undoClears || 0) + 1;
    if (this.persisted) this.persisted = { ...this.persisted, history: [] };
    if (this.failure) this.failure = { ...this.failure, history: [] };
    if (had) this.undoClearedByRemote = true;
  }
  rollback(change, result) {
    this.rollbacks = (this.rollbacks || 0) + 1;
    // O-1: cells / other: what Retry would send — every record cell that differs from the last saved state (this change's, and
    // any queued after it that was cancelled), and how many other differences there are (BoardModel.stateDiff).
    const previous = this.failure, state = this.toStorageState(), attempted = JSON.stringify(state), created = result.reconcile?.created || [];
    let base = this.parsedState(this.persisted.text), tried = state;
    if (created.length) { // new records this save did store before it failed: saved, so only what was typed in them since is pending
      base = JSON.parse(this.persisted.text); BoardModel.addCreated(base.data.workspaces, created, state.data.workspaces, result.reconcile);
      tried = JSON.parse(attempted); result.reconcile.applyTo(tried, { idsOnly: true });
      change = { ...change, ...(change.recordId != null ? { recordId: result.reconcile.id(change.recordId) } : {}), ...(Array.isArray(change.recordIds) ? { recordIds: change.recordIds.map((id) => result.reconcile.id(id)) } : {}) };
    }
    const diff = BoardModel.stateDiff(tried, base, change);
    this.failure = { text: attempted, history: this.history.slice(), change, code: result.code, unconfirmed: Boolean(result.unconfirmed), partial: Boolean(result.reconcile?.partial || (change.retry && this.retriedPartial)), unsure: Boolean(result.reconcile?.unsure || (change.retry && this.retriedUnconfirmed)), cells: diff.cells, other: diff.other, added: diff.added, ops: BoardModel.stateOps(tried, base) };
    this.adoptState(this.persisted.text); this.history = this.persisted.history.slice(); this.future = [];
    this.applyReconcile(result.reconcile);
    if (created.length) this.keepCreated(created, state.data.workspaces, result.reconcile);
    // Someone else changed (or deleted) it: the latest server version is now shown. Nothing is pending and Retry
    // must not re-send the stale change, so the failed attempt is dropped instead of kept for Retry.
    const stale = [StorageError.CODES.CONFLICT, StorageError.CODES.NOT_FOUND].includes(result.code) && result.reconcile;
    // O-1: an earlier failure this one replaces: its typed values that this attempt doesn't carry are copied to the kept list.
    // O-3: a stale change's typed values are copied too (compared with the server's version now shown). Copies only: nothing is
    // re-sent, and the controller offers them through the save status (AppController.keepEdits).
    const kept = previous ? this.keptCellsOf(previous, { against: state, reason: "replaced" }).filter((e) => !BoardModel.touchesCell(change, e)) : [];
    // Only a record the server's version changed (or removed) is a conflict; another record's pending cell, dropped with it (Retry
    // goes), is copied as "dropped".
    // A Retry refused by JARC itself (ResourceApiAdapter.blocked: several changes waited, a delete among them) would be refused each time:
    // what it held goes to Review. Nothing of it was sent by this Retry (the adapter asks before the first request); it is called "not
    // saved" only when no earlier attempt may have stored part of it (unconfirmed: no answer; partial: some of its writes were stored;
    // unsure: the server answered an attempt with an error of its own, which may come after the write).
    const unsendable = Boolean(change.retry && result.blocked), failed = this.failure;
    if (stale || unsendable) this.failure = null; // nothing waits any more: pins, deletes and group changes are listed too
    if (unsendable) { failed.unconfirmed = Boolean(this.retriedUnconfirmed); kept.push(...this.keptCellsOf(failed, { reason: "unsendable", text: attempted })); this.saveState = this.pendingSaves ? "saving" : "saved"; this.saveError = ""; }
    else if (stale) {
      const before = BoardModel.stateIndex(base), now = BoardModel.stateIndex({ data: { workspaces: this.workspaces } }), key = (c) => `${c.boardId}|${c.recordId}`;
      // attempted: the new records as they were, also when the server's latest copy just took them (or their board) out of the failure.
      kept.push(...this.keptCellsOf(failed, { reason: "conflict", text: attempted, conflict: (c) => !BoardModel.sameRow(now.get(key(c)), before.get(key(c))) }));
    }
    // The latest server copy came in as a live update would: older undo steps would quietly undo the colleague's change (or
    // delete their new record, or create a deleted one again), so the undo history is cleared the same way (applyRemote).
    if (unsendable) { /* set above */ }
    else if (stale) { this.saveState = this.pendingSaves ? "saving" : "saved"; this.saveError = ""; this.clearUndoForRemote(); }
    else { this.saveState = "error"; this.saveError = result.code; }
    // Which record cells went back (AppController.onRollback marks them); null for changes that aren't one record's cells.
    this.refusedChange = change.recordId != null && Array.isArray(change.fields) ? { boardId: change.boardId ?? null, recordId: change.recordId, fields: change.fields.slice() } : null;
    window.dispatchEvent(new CustomEvent("jarc-save", {detail:this.saveState}));
    window.dispatchEvent(new CustomEvent("jarc-rollback", {detail:{ code: result.code, op: change.op, refreshed: Boolean(stale), ...(unsendable ? { unsendable: true, unconfirmed: failed.unconfirmed } : {}), columnKey: change.columnKey || null, ...(result.details ? { details: result.details } : {}), ...(kept.length ? { keptEdits: kept } : {}) }}));
  }

  // A failed save that had already stored new records (Retry sends several changes at once; an import is sent in parts): those
  // records are on the server, so they join the board, the last saved state and its undo steps. Without them every later save
  // looked like deleting them and was refused until a reload. Retry keeps its own undo steps: there, undo removes the record.
  keepCreated(created, shown, reconcile) {
    const add = (workspaces) => BoardModel.addCreated(workspaces, created, shown, reconcile), manualSort = this.manualSort;
    const live = this.toStorageState(); add(live.data.workspaces); this.adoptState(JSON.stringify(live)); this.manualSort = manualSort;
    const text = JSON.parse(this.persisted.text); add(text.data.workspaces);
    this.persisted = { text: JSON.stringify(text), history: this.persisted.history.map((entry) => { const workspaces = JSON.parse(entry.workspaces); add(workspaces); return { ...entry, workspaces: JSON.stringify(workspaces) }; }) };
    this.history = this.persisted.history.slice();
  }
  // created: [{ boardId, row }] as the server stored them; shown: the workspaces as they were on screen, for the order of the rows.
  static addCreated(workspaces, created, shown, reconcile) {
    const find = (list, id) => list.flatMap((w) => w.boards || []).find((b) => String(reconcile.id(b.id)) === String(id));
    for (const boardId of new Set(created.map((c) => String(c.boardId)))) {
      const board = find(workspaces, boardId); if (!board) continue;
      const rows = new Map(created.filter((c) => String(c.boardId) === boardId).map((c) => [String(c.row.id), c.row])), known = new Set((board.records || []).map((r) => String(reconcile.id(r.id))));
      const order = (find(shown, boardId)?.records || []).map((r) => String(reconcile.id(r.id)));
      for (const id of rows.keys()) if (!order.includes(id)) order.push(id);
      const records = (board.records || []).slice(); let at = 0;
      for (const id of order) {
        if (rows.has(id) && !known.has(id)) { records.splice(at, 0, JSON.parse(JSON.stringify(rows.get(id)))); at += 1; }
        else if (known.has(id)) { const i = records.findIndex((r) => String(reconcile.id(r.id)) === id); if (i >= 0) at = i + 1; }
      }
      board.records = records;
    }
  }

  // ---- O-1 / O-3: the cell values a failed save would send ("pending cells"), and copies of them once they stop being pending
  // without being saved. Pending cells are every record cell (a board column of a record the last saved state has) where the
  // failed state differs from the last saved state: the failed change's, and any change queued after it (cancelled when it
  // failed, StorageService.commit) that Retry sends too. Everything else that differs (new or deleted records, groups, column
  // settings, board settings) is only counted (failure.other). New records are MINOR-1's (AppController.keepUnsavedCreates).
  // Copies are handed to the controller (in memory only, never stored); nothing here changes what is saved or retried.
  static KEPT_SKIP_TYPES = new Set(["connect", "mirror", "files", "formula"]);
  static DIFF_SKIP_TYPES = new Set(["mirror", "formula"]); // computed: never sent, so never a difference
  static ROW_META = new Set(["id", "activity", "updatedAt", "createdAt"]); // this tab's bookkeeping, not sent with a record
  static BOARD_META = new Set(["records", "activity", "updatedAt", "load", "openCount", "favorite", "lastView", "recordCount", "nextItemNumber"]);
  // boardId → board as "b|<id>", "<boardId>|<recordId>" → record, for a parsed storage state.
  static stateIndex(state) {
    const index = new Map();
    for (const w of state?.data?.workspaces || []) for (const b of w.boards || []) { index.set(`b|${b.id}`, b); for (const r of b.records || []) index.set(`${b.id}|${r.id}`, r); }
    return index;
  }
  // A stored state text, parsed for reading only (never changed): the last two are kept, so the saved and failed states aren't
  // parsed again for each rollback or live update.
  parsedState(text) {
    const cache = (this.parsedStates ||= []), hit = cache.find((e) => e.text === text); if (hit) return hit.state;
    let state = null; try { state = JSON.parse(text); } catch { state = null; }
    cache.unshift({ text, state }); cache.length = Math.min(cache.length, 2);
    return state;
  }
  // The session ended (AppController.stopReconnect): the parsed copies go with it.
  forgetParsedStates() { this.parsedStates = null; }
  // { cells, other, added }: the record cells that differ between a failed state and the last saved state (the failed change's first),
  // how many other differences there are, and how many of those are records the saved state doesn't have. Both states parsed; neither is changed.
  static stateDiff(attempted, base, change = null) {
    const cells = []; let other = 0, added = 0;
    if (!attempted || !base) return { cells, other: 1, added };
    const boards = (s) => { const m = new Map(); for (const w of s?.data?.workspaces || []) for (const b of w.boards || []) m.set(String(b.id), b); return m; };
    const shape = (s) => JSON.stringify((s?.data?.workspaces || []).map((w) => ({ ...w, boards: (w.boards || []).map((b) => b.id) })));
    if (shape(attempted) !== shape(base)) other += 1;
    const from = boards(attempted), saved = boards(base);
    for (const [id, board] of from) {
      const was = saved.get(id); if (!was) { other += 1; continue; }
      for (const k of new Set([...Object.keys(board), ...Object.keys(was)])) if (!BoardModel.BOARD_META.has(k) && !BoardModel.sameValue(board[k], was[k])) { other += 1; break; }
      const columns = new Map((board.columns || []).map((c) => [c.key, c])), grouped = (board.columns || []).some((c) => c.type === "group");
      const rows = new Map((was.records || []).map((r) => [String(r.id), r])), seen = new Set();
      for (const row of board.records || []) {
        const prior = rows.get(String(row.id)); seen.add(String(row.id));
        if (!prior) { other += 1; added += 1; continue; }
        for (const k of new Set([...Object.keys(row), ...Object.keys(prior)])) {
          if (BoardModel.ROW_META.has(k) || (k === "@group" && grouped) || BoardModel.sameValue(row[k], prior[k])) continue;
          const column = columns.get(k);
          if (column && BoardModel.DIFF_SKIP_TYPES.has(column.type)) continue;
          if (column && !BoardModel.KEPT_SKIP_TYPES.has(column.type)) cells.push({ boardId: board.id, boardName: board.name || "", recordId: row.id, recordName: String(row.serial || "") || "Untitled", field: k, label: column.label || k, type: column.type, value: row[k] });
          else other += 1;
        }
      }
      for (const r of rows.keys()) if (!seen.has(r)) other += 1;
      // Record order (a drag-reorder): Retry sends it as positions (ResourceApiAdapter.syncRecords), so it is a difference too.
      const order = (list) => (list || []).map((r) => String(r.id)).filter((r) => rows.has(r) && seen.has(r)).join("|");
      if (order(board.records) !== order(was.records)) other += 1;
    }
    for (const id of saved.keys()) if (!from.has(id)) other += 1;
    cells.sort((a, b) => Number(BoardModel.touchesCell(change, b)) - Number(BoardModel.touchesCell(change, a))); // stable
    return { cells, other, added };
  }
  // The pins, record deletes and group changes a failed state holds that the last saved state doesn't (parsed; neither is changed).
  // Only to name them once they stop being pending (keptOperations): never used to send or repeat anything. A record that is on
  // another board in the failed state was moved, not deleted. Groups gone and groups new are kept together: they may be renames.
  static stateOps(attempted, base) {
    const out = [], boards = (s) => new Map((s?.data?.workspaces || []).flatMap((w) => w.boards || []).map((b) => [String(b.id), b]));
    const from = boards(attempted), saved = boards(base), name = (r) => String(r.serial || "") || "Untitled";
    const placed = new Map(); for (const b of from.values()) for (const r of b.records || []) placed.set(String(r.id), b);
    for (const w of attempted?.data?.workspaces || []) {
      const was = (base?.data?.workspaces || []).find((x) => String(x.id) === String(w.id)); if (!was) continue;
      for (const key of ["name", "description", "icon", "color", "archived"]) if (!BoardModel.sameValue(w[key], was[key])) out.push({ kind: "workspace", boardId: null, boardName: w.name || was.name || "", workspaceId: w.id, key, value: w[key] });
    }
    for (const [id, board] of from) {
      const was = saved.get(id); if (!was) continue;
      const at = { boardId: board.id, boardName: board.name || "" }, rows = new Map((was.records || []).map((r) => [String(r.id), r]));
      for (const row of board.records || []) { const prior = rows.get(String(row.id)); if (prior && Boolean(row.pinned) !== Boolean(prior.pinned)) out.push({ ...at, kind: "pin", recordId: row.id, recordName: name(row), pinned: Boolean(row.pinned) }); }
      const gone = (was.records || []).filter((r) => !placed.has(String(r.id))), away = new Map(), here = new Set((board.records || []).map((r) => String(r.id)));
      for (const r of was.records || []) { const to = placed.get(String(r.id)); if (to && String(to.id) !== id && !here.has(String(r.id))) away.set(to, [...(away.get(to) || []), { id: r.id, name: name(r) }]); }
      for (const [to, records] of away) out.push({ ...at, kind: "boardMove", toId: to.id, toName: to.name || "", records });
      if (gone.length) out.push({ ...at, kind: "delete", records: gone.map((r) => ({ id: r.id, name: name(r) })) });
      const now = board.groups || [], old = was.groups || [], add = now.filter((g) => !old.includes(g)), remove = old.filter((g) => !now.includes(g));
      if (add.length || remove.length) out.push({ ...at, kind: "group", add, remove });
      out.push(...BoardModel.stateLayoutOps(board, was, rows, at, name));
    }
    return out;
  }
  // The rest of what a board's failed state can hold that isn't a cell: records archived or moved to another group (a board without a
  // group column), linked records and files, the order of the rows, and the board's own settings (name, columns…).
  static stateLayoutOps(board, was, rows, at, name) {
    const out = [], moved = new Map(), archived = new Map(), same = BoardModel.sameValue, push = (map, key, r) => map.set(key, [...(map.get(key) || []), { id: r.id, name: name(r) }]);
    const columns = new Map((board.columns || []).map((c) => [c.key, c])), grouped = (board.columns || []).some((c) => c.type === "group"), groupKey = grouped ? (board.columns || []).find((c) => c.type === "group").key : "@group";
    for (const row of board.records || []) {
      const prior = rows.get(String(row.id)); if (!prior) continue;
      if (!grouped && !same(row["@group"], prior["@group"]) && row["@group"]) push(moved, row["@group"], row);
      if (Boolean(row.archived) !== Boolean(prior.archived)) push(archived, Boolean(row.archived), row);
      for (const c of columns.values()) if (["connect", "files"].includes(c.type) && !same(row[c.key], prior[c.key])) out.push({ ...at, kind: "link", recordId: row.id, recordName: name(row), field: c.key, label: c.label || c.key, value: row[c.key] });
    }
    for (const [group, records] of moved) out.push({ ...at, kind: "move", group, records });
    for (const [value, records] of archived) out.push({ ...at, kind: "archive", archived: value, records });
    // Order: of the records both have, without those whose group changed too (they move with it).
    const present = new Set((board.records || []).map((r) => String(r.id))), regrouped = new Set((board.records || []).filter((r) => { const p = rows.get(String(r.id)); return p && !same(r[groupKey], p[groupKey]); }).map((r) => String(r.id)));
    const order = (list) => (list || []).map((r) => String(r.id)).filter((r) => rows.has(r) && present.has(r) && !regrouped.has(r)), ids = order(board.records);
    if (ids.join("|") !== order(was.records).join("|")) out.push({ ...at, kind: "order", ids });
    const changed = [...new Set([...Object.keys(board), ...Object.keys(was)])].filter((k) => !BoardModel.BOARD_META.has(k) && !["manualOrder", "groups", "groupMeta"].includes(k) && !same(board[k], was[k]));
    for (const key of changed) out.push({ ...at, kind: "setting", key, value: board[key], ...(key === "savedViews" ? { names: BoardModel.changedViews(board[key], was[key]) } : {}) });
    // Groups both have: their order, colour and archive state (groups added, removed or renamed are the "group" change above).
    const both = (list, other) => (list || []).filter((g) => (other || []).includes(g)), now = both(board.groups, was.groups);
    if (now.join("\n") !== both(was.groups, board.groups).join("\n")) out.push({ ...at, kind: "groupOrder", groups: now });
    for (const g of now) for (const key of ["color", "archived"]) { const value = board.groupMeta?.[g]?.[key] || "", prior = was.groupMeta?.[g]?.[key] || ""; if (value !== prior) out.push({ ...at, kind: "groupMeta", group: g, key, value }); }
    return out;
  }
  static changedViews(now = [], was = []) {
    const a = new Map((now || []).map((v) => [String(v.id), v])), b = new Map((was || []).map((v) => [String(v.id), v]));
    return [...new Set([...a.keys(), ...b.keys()])].filter((id) => !BoardModel.sameValue(a.get(id), b.get(id))).map((id) => String((a.get(id) || b.get(id)).name || ""));
  }
  // Two copies of a record hold the same data (this tab's bookkeeping aside).
  static sameRow(a, b) {
    if (!a || !b) return false;
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) if (!BoardModel.ROW_META.has(k) && !BoardModel.sameValue(a[k], b[k])) return false;
    return true;
  }
  // The newer change edits that same cell itself (the person typed it again): the earlier value was replaced on purpose, not lost.
  static touchesCell(change, cell) {
    if (!["updateRecord", "updateRecords"].includes(change?.op) || !Array.isArray(change.fields) || !change.fields.includes(cell.field)) return false;
    const ids = change.recordId != null ? [change.recordId] : change.recordIds || [];
    return ids.some((id) => String(id) === String(cell.recordId));
  }
  static sameValue(a, b) { const norm = (v) => (v === undefined || v === null ? "" : v); return JSON.stringify(norm(a)) === JSON.stringify(norm(b)); }
  static cellText(cell, value) {
    if (value === undefined || value === null) return "";
    if (cell?.type === "checkbox") return value ? "Checked" : "Not checked";
    if (Array.isArray(value)) return value.map((v) => (v && typeof v === "object" ? String(v.name ?? v.label ?? JSON.stringify(v)) : String(v))).join(", ");
    return typeof value === "object" ? JSON.stringify(value) : String(value);
  }
  // The pending cell of the current board at (recordId, field) for the cell marker: { text, unconfirmed } or null.
  pendingMark(recordId, field) {
    const cells = this.failure?.cells; if (!cells?.length) return null;
    if (this.pendingMarksFor !== cells) { this.pendingMarksFor = cells; this.pendingMarks = new Map(cells.map((c) => [`${c.boardId}|${c.recordId}|${c.field}`, c])); }
    const cell = this.pendingMarks.get(`${this.board?.id}|${recordId}|${field}`);
    return cell ? { text: BoardModel.cellText(cell, cell.value), unconfirmed: Boolean(this.failure.unconfirmed) } : null;
  }
  // What the save status (and the PE-3 warning) names while a failure waits: the first pending cell, and how many changes
  // Retry would send in all (every pending cell and every other difference). null when no record cell is pending.
  pendingSummary() {
    const cells = this.failure?.cells; if (!cells?.length) return null;
    const first = cells[0];
    return { count: cells.length + (this.failure.other || 0), label: first.label, record: first.recordName, value: BoardModel.cellText(first, first.value), unconfirmed: Boolean(this.failure.unconfirmed) };
  }
  // Copies of a failure's pending cells that stop being pending. against: a state (parsed, or its text) that may hold the same
  // values (the newer save that stored them, or the newer failure that carries them again): those are saved or still pending, so
  // not copied. A cell this tab already shows with the typed value lost nothing either. "now": what this tab shows now; deleted:
  // its board is here but the record isn't. unconfirmed: the failure was a save JARC couldn't confirm (PE-1), so the value may
  // be on the server: never called "not saved". conflict: true, false, or a function of the cell (rollback's stale case).
  keptCellsOf(failure, { against = null, reason, conflict = false, text = failure?.text }) {
    const cells = failure?.cells || [], fresh = this.keptNewRecords(failure && { ...failure, text }, { against, reason }).concat(this.keptOperations(failure, reason, against)); if (!cells.length) return fresh;
    const other = against ? BoardModel.stateIndex(typeof against === "string" ? this.parsedState(against) : against) : null;
    const live = BoardModel.stateIndex({ data: { workspaces: this.workspaces } }), unconfirmed = Boolean(failure.unconfirmed), out = [];
    for (const c of cells) {
      const held = other?.get(`${c.boardId}|${c.recordId}`);
      if (held && BoardModel.sameValue(held[c.field], c.value)) continue;
      const board = live.get(`b|${c.boardId}`), row = live.get(`${c.boardId}|${c.recordId}`);
      if (row && BoardModel.sameValue(row[c.field], c.value)) continue;
      const unloaded = Boolean(board) && !row && this.boardLoadState(board.id).state === "partial"; // a large board: not shown here, not known to be deleted
      const clash = (typeof conflict === "function" ? conflict(c) : conflict) && !unloaded;
      out.push({ id: `${c.boardId}|${c.recordId}|${c.field}`, boardId: c.boardId, boardName: board?.name || c.boardName, recordId: c.recordId, recordName: row ? (String(row.serial || "") || "Untitled") : c.recordName, field: c.field, label: c.label, yours: BoardModel.cellText(c, c.value), now: row ? BoardModel.cellText(c, row[c.field]) : null, deleted: Boolean(board) && !row && !unloaded, conflict: clash, reason: clash || reason !== "conflict" ? reason : "dropped", unconfirmed });
    }
    return out.concat(fresh);
  }
  // What a kept copy of a new record can't hold: linked records and files (named in Review, so it never looks complete). Mirrors and
  // formulas are worked out again by themselves.
  static omittedLabels(columns, row) {
    return (columns || []).filter((c) => ["connect", "files"].includes(c.type) && (Array.isArray(row[c.key]) ? row[c.key].length : row[c.key] && typeof row[c.key] === "object" ? Object.keys(row[c.key]).length : row[c.key])).map((c) => c.label || c.key);
  }
  // The same for new records a failed change held: one entry each, with everything filled in. Not those JARC couldn't confirm
  // (AppController.keepUnsavedCreates offers them), nor any that the newer save stored or that are on the board.
  keptNewRecords(failure, { against = null, reason } = {}) {
    if (!failure?.text || !failure.other) return [];
    const live = new Set(this.workspaces.flatMap((w) => w.boards || []).map((b) => String(b.id))), out = [];
    for (const { board: b, row, id } of this.newRecordsIn(failure.text, against)) {
      const filled = (b.columns || []).filter((c) => !BoardModel.KEPT_SKIP_TYPES.has(c.type) && this.hasValue(row[c.key]));
      const omitted = BoardModel.omittedLabels(b.columns, row);
      if (!filled.length && !omitted.length) continue;
      out.push({ id: `${b.id}|${id}|new`, newRecord: true, boardId: b.id, boardName: b.name || "", recordId: row.id, recordName: String(row.serial || "") || "Untitled", field: null, label: "New record", yours: filled.map((c) => `${c.label || c.key}: ${BoardModel.cellText(c, row[c.key])}`).join("\n"), ...(omitted.length ? { omitted } : {}), now: null, deleted: false, boardGone: !live.has(String(b.id)), conflict: false, unconfirmed: false, reason: reason === "conflict" ? "dropped" : reason });
    }
    return out;
  }
  // The new records in a failed state's text that were never stored: { board, row, id }. Not those JARC couldn't confirm, nor any that
  // are on the board or in the other state (against).
  newRecordsIn(text, against = null) {
    const index = (state) => BoardModel.stateIndex(state), has = (map, boardId, id) => map.has(`${boardId}|${id}`);
    const live = index({ data: { workspaces: this.workspaces } }), other = against ? index(typeof against === "string" ? this.parsedState(against) : against) : new Map();
    const uncertain = this.storage?.adapter?.uncertainIds, out = [];
    for (const w of this.parsedState(text)?.data?.workspaces || []) for (const b of w.boards || []) for (const row of b.records || []) {
      const id = this.latestId(row.id); // a server ID: not a new record
      if (!this.serverBacked || BoardModel.isRecordId(id) || uncertain?.has(String(row.id)) || has(live, b.id, row.id) || has(live, b.id, id) || has(other, b.id, row.id) || has(other, b.id, id)) continue;
      out.push({ board: b, row, id });
    }
    return out;
  }
  // The same for pins, record deletes and group changes a newer save left behind: what wasn't done and how to do it again, never a way
  // to repeat it by itself. Not those in effect here or in the state just saved (against), nor those a newer failure still offers for Retry.
  keptOperations(failure, reason, against = null) {
    const ops = failure?.ops || []; if (!ops.length || failure === this.failure) return [];
    const live = BoardModel.stateIndex({ data: { workspaces: this.workspaces } }), adapter = this.storage?.adapter, out = [];
    const other = against ? BoardModel.stateIndex(typeof against === "string" ? this.parsedState(against) : against) : null;
    const pending = new Set((this.failure?.ops || []).flatMap((o) => this.operationKeys(o)));
    // Deleted since: the server said so, or it isn't on a board that is fully loaded. On a large board it may only be unloaded: still listed.
    const gone = (board, id) => Boolean(adapter?.deletedHere?.has(this.latestId(id)) || adapter?.vanishedIds?.has(this.latestId(id)) || (board && this.boardLoadState(board.id).state === "full" && !live.has(`${board.id}|${this.idOf(id)}`)));
    for (const o of ops) {
      if (o.kind === "workspace") {
        const at = (state) => (state?.data?.workspaces || []).find((w) => String(w.id) === String(this.idOf(o.workspaceId)) || String(w.id) === String(o.workspaceId)), has = (w) => w && BoardModel.sameValue(w[o.key], o.value);
        const now = at({ data: { workspaces: this.workspaces } }), then = against ? at(typeof against === "string" ? this.parsedState(against) : against) : null, key = this.operationKeys(o)[0];
        if (pending.has(key) || has(now) || has(then)) continue;
        const label = { name: "Workspace name", description: "Workspace description", archived: o.value ? "Archive workspace" : "Restore workspace" }[o.key] || `Workspace ${o.key}`;
        out.push({ id: key, operation: true, boardId: null, boardName: now?.name || o.boardName, recordId: null, recordName: now?.name || o.boardName || "Workspace", field: null, label, yours: typeof o.value === "string" && o.value ? o.value : label, redo: "Open the workspace's menu and make the change again if it is still needed.", now: null, deleted: false, conflict: false, unconfirmed: Boolean(failure.unconfirmed), reason: reason === "conflict" ? "dropped" : reason });
        continue;
      }
      const board = live.get(`b|${this.idOf(o.boardId)}`), held = other?.get(`b|${o.boardId}`), boardName = board?.name || o.boardName, waits = (key) => pending.has(key), keys = this.operationKeys(o);
      const add = (recordName, label, yours, redo, deleted = false) => out.push({ id: keys.join(","), operation: true, boardId: o.boardId, boardName, recordId: o.recordId ?? null, recordName, field: null, label, yours, redo, now: null, deleted, conflict: false, unconfirmed: Boolean(failure.unconfirmed), reason: reason === "conflict" ? "dropped" : reason });
      if (o.kind === "pin") {
        const row = live.get(`${this.idOf(o.boardId)}|${this.idOf(o.recordId)}`), label = o.pinned ? "Pin record" : "Unpin record", deleted = !row && gone(board, o.recordId);
        const then = other?.get(`${o.boardId}|${o.recordId}`);
        if (waits(keys[0]) || (row && Boolean(row.pinned) === o.pinned) || (then && Boolean(then.pinned) === o.pinned)) continue;
        add(row ? String(row.serial || "") || "Untitled" : o.recordName, label, label, deleted ? "The record has been deleted since." : `Open the record's menu and choose ${label}.`, deleted);
      } else if (o.kind === "delete") {
        const left = o.records.filter((r, i) => !waits(keys[i]) && !gone(board, r.id));
        if (!left.length) continue;
        const n = left.length, names = left.slice(0, 50).map((r) => r.name).join("\n") + (n > 50 ? `\nand ${n - 50} more` : "");
        add(n === 1 ? left[0].name : `${n} records`, n === 1 ? "Delete record" : "Delete records", names, `Check that ${n === 1 ? "it should" : "they should"} still be deleted, then ${n === 1 ? "open the record's menu" : "select them"} and choose Delete.`);
      } else if (o.kind === "move" || o.kind === "archive") {
        const done = (index, boardId, r) => { const row = index?.get(`${boardId}|${r.id}`) || index?.get(`${boardId}|${this.idOf(r.id)}`); return row && (o.kind === "move" ? BoardModel.sameValue(row["@group"], o.group) : Boolean(row.archived) === o.archived); };
        const left = o.records.filter((r, i) => !waits(keys[i]) && !gone(board, r.id) && !done(live, this.idOf(o.boardId), r) && !done(other, o.boardId, r));
        if (!left.length) continue;
        const n = left.length, one = n === 1, names = left.slice(0, 50).map((r) => r.name).join("\n") + (n > 50 ? `\nand ${n - 50} more` : ""), what = o.kind === "move" ? "Move to group" : o.archived ? "Archive" : "Restore";
        add(one ? left[0].name : `${n} records`, o.kind === "move" ? what : `${what} record${one ? "" : "s"}`, o.kind === "move" ? `To “${o.group}”:\n${names}` : names, o.kind === "move" ? `Move ${one ? "the record" : "the records"} to the group “${o.group}” again.` : `${what} ${one ? "the record" : "the records"} again.`);
      } else if (o.kind === "boardMove") {
        const to = live.get(`b|${this.idOf(o.toId)}`), there = (index, r) => index?.has(`${this.idOf(o.toId)}|${this.latestId(r.id)}`) || index?.has(`${o.toId}|${r.id}`);
        const left = o.records.filter((r, i) => !waits(keys[i]) && !there(live, r) && !there(other, r) && !(adapter?.deletedHere?.has(this.latestId(r.id))));
        if (!left.length) continue;
        const n = left.length, one = n === 1, toName = to?.name || o.toName || "the other board", names = left.slice(0, 50).map((r) => r.name).join("\n") + (n > 50 ? `\nand ${n - 50} more` : "");
        add(one ? left[0].name : `${n} records`, "Move to board", `To “${toName}”:\n${names}`, failure.unconfirmed ? `Check both boards first. If ${one ? "the record is" : "the records are"} still only here, reload the page, then move ${one ? "it" : "them"} to “${toName}” again.` : `Check both boards first, then move ${one ? "the record" : "the records"} to “${toName}” again if ${one ? "it is" : "they are"} still only here.`); // unconfirmed: this tab won't send that move again before it has read everything again
      } else if (o.kind === "groupOrder") {
        const is = (b) => b && (b.groups || []).filter((g) => o.groups.includes(g)).join("\n") === o.groups.filter((g) => (b.groups || []).includes(g)).join("\n");
        if (waits(keys[0]) || is(board) || is(held)) continue;
        add(boardName || "Board", "Group order", o.groups.join("\n"), "Use Move up or Move down in the group's menu to put the groups in this order again.");
      } else if (o.kind === "groupMeta") {
        const is = (b) => b && (b.groupMeta?.[o.group]?.[o.key] || "") === o.value;
        if (waits(keys[0]) || is(board) || is(held) || (board && !(board.groups || []).includes(o.group))) continue;
        const label = o.key === "color" ? "Group colour" : o.value ? "Archive group" : "Restore group";
        add(`Group “${o.group}”`, label, label, "Open the group's menu and make the change again.");
      } else if (o.kind === "link") {
        const row = live.get(`${this.idOf(o.boardId)}|${this.idOf(o.recordId)}`), then = other?.get(`${o.boardId}|${o.recordId}`);
        if (waits(keys[0]) || (row && BoardModel.sameValue(row[o.field], o.value)) || (then && BoardModel.sameValue(then[o.field], o.value))) continue;
        add(o.recordName, o.label, `Change ${o.label}`, `Open the record and change ${o.label} again.`);
      } else if (o.kind === "order") {
        if (waits(keys[0])) continue;
        const wanted = o.ids.map((x) => String(this.idOf(x))), at = new Set(wanted), now = (b) => (b?.records || []).map((r) => String(this.idOf(r.id))).filter((x) => at.has(x));
        const matches = (b) => { if (!b) return false; const list = now(b), in_ = new Set(list); return list.join("|") === wanted.filter((x) => in_.has(x)).join("|"); }; // one set per board: there can be thousands of rows
        if (matches(board) || matches(held) || (board && now(board).length < 2)) continue;
        add(boardName || "Board", "Row order", "The order you gave the rows", "Drag the rows into place again.");
      } else if (o.kind === "setting") {
        // Only where the server's latest copy took it (a newer save that left it behind is a separate, recorded follow-up).
        if (!["live", "conflict", "unsendable"].includes(reason) || waits(keys[0]) || (board && BoardModel.sameValue(board[o.key], o.value)) || (held && BoardModel.sameValue(held[o.key], o.value))) continue;
        const text = typeof o.value === "string" && o.value ? o.value : o.key === "columns" ? (o.value || []).map((c) => c.label || c.key).join(", ") : o.names?.length ? o.names.join("\n") : "", label = { name: "Board name", description: "Board description", columns: "Columns", savedViews: "Saved views" }[o.key] || "Board settings";
        add(boardName || "Board", label, text || "A change to the board's settings", `Check ${label === "Columns" ? "the board's columns" : label === "Board settings" ? "the board's settings" : `the ${label.toLowerCase()}`} and make the change again if it is still needed.`);
      } else {
        const has = (b, g) => Boolean(b?.groups?.includes(g)), q = (list) => list.map((g) => `“${g}”`).join(", ");
        const come = o.add.filter((g, i) => !waits(keys[i]) && !has(board, g) && !has(held, g)), went = o.remove.filter((g, i) => !waits(keys[o.add.length + i]) && (!board || has(board, g)) && (!held || has(held, g)));
        if (!come.length && !went.length) continue;
        // Groups both gone and new: a rename can't be told from a delete and an add, so neither is claimed.
        if (o.add.length && o.remove.length) {
          const single = o.add.length === 1 && o.remove.length === 1 && come.length && went.length;
          add(went.length === 1 ? `Group ${q(went)}` : `Groups of ${boardName || "the board"}`, "Change groups", single ? `Change group ${q(went)} to ${q(come)}` : [went.length ? `Renamed or deleted: ${q(went)}` : "", come.length ? `New names: ${q(come)}` : ""].filter(Boolean).join("\n"), "Check the board's groups. Rename or delete a group from its menu; add one with Add new group at the end of the board.");
        } else if (come.length) add(`${come.length === 1 ? "Group" : "Groups"} ${q(come)}`, "Add group", `Add ${q(come)}`, `Choose Add new group at the end of the board and enter ${q(come)}.`);
        else add(`${went.length === 1 ? "Group" : "Groups"} ${q(went)}`, "Delete group", `Delete ${q(went)}`, `Check that ${went.length === 1 ? "it" : "they"} should still be deleted, then open the group's menu and choose Delete group.`);
      }
    }
    return out;
  }
  operationKeys(o) {
    const at = `${this.idOf(o.boardId)}|op`;
    if (o.kind === "move" || o.kind === "archive") return o.records.map((r) => `${at}|${o.kind}|${this.latestId(r.id)}|${o.kind === "move" ? o.group : o.archived}`);
    if (o.kind === "boardMove") return o.records.map((r) => `${at}|boardMove|${this.latestId(r.id)}|${this.idOf(o.toId)}`);
    if (o.kind === "groupOrder") return [`${at}|groupOrder`];
    if (o.kind === "groupMeta") return [`${at}|groupMeta|${o.group}|${o.key}`];
    if (o.kind === "workspace") return [`w|${this.idOf(o.workspaceId)}|op|${o.key}`];
    if (o.kind === "link") return [`${at}|link|${this.latestId(o.recordId)}|${o.field}`];
    if (o.kind === "order") return [`${at}|order`];
    if (o.kind === "setting") return [`${at}|setting|${o.key}`];
    return o.kind === "pin" ? [`${at}|pin|${this.latestId(o.recordId)}`] : o.kind === "delete" ? o.records.map((r) => `${at}|delete|${this.latestId(r.id)}`) : [...o.add.map((g) => `${at}|group|add|${g}`), ...o.remove.map((g) => `${at}|group|remove|${g}`)];
  }
  // A move to another board that waits for Retry is a record gone here and present there. When the server's copy brought one of the two
  // boards (or the record) back, only half of it is left: Retry would delete the record without a copy, or copy it and leave it. The record
  // goes back to where the last saved state has it, so the move is out of the failure (keptOperations lists it). Values typed in it that
  // the server's copy didn't change stay with it, for Retry; the others are returned, to be copied.
  settleHalfMoves(earlier, saved) {
    const moves = (earlier?.ops || []).filter((o) => o.kind === "boardMove"); if (!moves.length || !this.failure || this.failure.text === earlier.text) return [];
    const state = JSON.parse(this.failure.text), index = BoardModel.stateIndex(state), base = BoardModel.stateIndex(this.parsedState(this.persisted.text)), was = BoardModel.stateIndex(this.parsedState(earlier.text)), before = saved ? BoardModel.stateIndex(this.parsedState(saved)) : base;
    const lost = []; let changed = false;
    for (const o of moves) {
      const fromId = String(this.idOf(o.boardId)), toId = String(this.idOf(o.toId)), from = index.get(`b|${fromId}`), to = index.get(`b|${toId}`), savedFrom = base.get(`b|${fromId}`), savedTo = base.get(`b|${toId}`), back = new Map(), out = new Set(); let whole = 0;
      for (const r of o.records) {
        const id = String(this.idOf(r.id)), here = index.has(`${fromId}|${id}`), there = index.has(`${toId}|${id}`), home = base.get(`${fromId}|${id}`);
        // Still whole. Also when the last saved state no longer has it here (someone deleted the original): it stays in the failure, on
        // the other board, the only place this tab still holds it.
        if (there && !here) { whole += 1; continue; }
        if (there && !base.has(`${toId}|${id}`)) out.add(id);
        if (!home) continue;
        const mine = was.get(`${o.toId}|${r.id}`), then = before.get(`${o.boardId}|${r.id}`), row = JSON.parse(JSON.stringify(home));
        if (mine && then) for (const c of from?.columns || []) {
          if (BoardModel.KEPT_SKIP_TYPES.has(c.type) || c.type === "group" || BoardModel.sameValue(mine[c.key], then[c.key])) continue;
          if (BoardModel.sameValue(home[c.key], then[c.key])) row[c.key] = mine[c.key];
          else lost.push({ boardId: fromId, boardName: from.name || "", recordId: id, recordName: String(row.serial || "") || "Untitled", field: c.key, label: c.label || c.key, type: c.type, value: mine[c.key] });
        }
        back.set(id, row);
      }
      if (!out.size && !back.size) continue;
      changed = true;
      if (to && out.size) to.records = to.records.filter((r) => !out.has(String(r.id)));
      // Columns the move had added to the other board go with it, unless the server has them by now.
      if (to && savedTo && !whole) { const had = new Set((savedTo.columns || []).map((c) => c.key)), brought = new Set((savedFrom?.columns || []).map((c) => c.key)); to.columns = (to.columns || []).filter((c) => had.has(c.key) || !brought.has(c.key)); }
      if (from && back.size) { // in the saved order, after the nearest record before it that is here
        const rest = from.records.filter((r) => !back.has(String(r.id))), place = new Map(rest.map((r, i) => [String(r.id), i])), after = new Map(); let last = -1;
        for (const r of savedFrom?.records || []) { const id = String(r.id); if (back.has(id)) (after.get(last) || after.set(last, []).get(last)).push(back.get(id)); else if (place.has(id)) last = place.get(id); }
        from.records = [...(after.get(-1) || []), ...rest.flatMap((r, i) => [r, ...(after.get(i) || [])])];
      }
    }
    if (changed) this.failure = { ...this.failure, text: JSON.stringify(state) };
    return lost;
  }
  // A row order the server's copy replaced: the board's "manual order" setting that came with it would do nothing by itself, yet Retry
  // would send it and report "saved". It leaves the failure with the order (which keptOperations lists).
  withoutLoneOrderSetting(failure) {
    const orders = (failure?.ops || []).filter((o) => o.kind === "order"); if (!orders.length) return failure;
    const base = BoardModel.stateIndex(this.parsedState(this.persisted.text)), now = this.parsedState(failure.text), index = BoardModel.stateIndex(now), still = new Set(BoardModel.stateOps(now, this.parsedState(this.persisted.text)).filter((o) => o.kind === "order").map((o) => String(o.boardId)));
    const lone = orders.map((o) => String(this.idOf(o.boardId))).filter((id) => !still.has(id) && index.has(`b|${id}`) && base.has(`b|${id}`) && !BoardModel.sameValue(index.get(`b|${id}`).manualOrder, base.get(`b|${id}`).manualOrder));
    if (!lone.length) return failure;
    const state = JSON.parse(failure.text); // its own copy: the parsed ones are shared
    for (const w of state.data.workspaces) for (const b of w.boards || []) if (lone.includes(String(b.id))) { const was = base.get(`b|${b.id}`).manualOrder; if (was === undefined) delete b.manualOrder; else b.manualOrder = was; }
    return { ...failure, text: JSON.stringify(state) };
  }
  // A colleague's change (live update) replaced a record the failure holds (applyReconcile rewrote failure.text): its typed
  // values there would no longer be sent by Retry, so they are copied as a conflict and stop being pending. What Retry would
  // still send is worked out again (stateDiff): the failure stays, with Retry, while anything still differs from the last saved
  // state (another cell, a queued change, a new record, a column change); only a failure with nothing left goes.
  // earlier: the failure as it was before that change. A board read again whole holds only the server's records, so a refused new record
  // went out of the failure: what was typed is copied, and Retry, which would report "saved" without creating it, is withdrawn.
  // saved: the last saved state before that change. Only a record that really differs from it now was changed by someone else.
  releaseReplacedCells(earlier = null, saved = null) {
    // The same for pins, deletes and group changes it replaced (keptOperations): Retry would report "saved" without doing them.
    const halves = this.settleHalfMoves(earlier, saved);
    const failure = this.failure = this.withoutLoneOrderSetting(this.failure), cells = (failure?.cells || []).concat(halves);
    const dropped = Boolean(failure?.added && earlier && earlier.text !== failure.text && this.newRecordsIn(earlier.text, failure.text).length);
    const touched = Boolean(failure && earlier && earlier.text !== failure.text); // the server's copy rewrote something Retry holds
    if (!cells.length && !failure?.ops?.length && !dropped && !touched) return;
    const now = this.parsedState(failure.text), index = BoardModel.stateIndex(now), base = this.parsedState(this.persisted.text), ops = BoardModel.stateOps(now, base);
    const replaced = cells.filter((c) => { const r = index.get(`${c.boardId}|${c.recordId}`); return !r || !BoardModel.sameValue(r[c.field], c.value); });
    const held = new Set(ops.flatMap((o) => this.operationKeys(o))), lost = (failure.ops || []).some((o) => this.operationKeys(o).some((k) => !held.has(k)));
    const diff = BoardModel.stateDiff(now, base, failure.change), empty = !diff.cells.length && !diff.other;
    if (!replaced.length && !lost && !dropped && !empty) return;
    const before = saved ? BoardModel.stateIndex(this.parsedState(saved)) : null, shown = BoardModel.stateIndex({ data: { workspaces: this.workspaces } });
    const kept = this.keptCellsOf({ cells: replaced, unconfirmed: failure.unconfirmed }, { reason: "live", conflict: (c) => { const was = before?.get(`${c.boardId}|${c.recordId}`); return !was || !BoardModel.sameRow(shown.get(`${c.boardId}|${c.recordId}`), was); } });
    if (dropped) kept.push(...this.keptNewRecords(earlier, { against: failure.text, reason: "live" }));
    // A new record JARC couldn't confirm: the status keeps offering the check (Retry never sends it again).
    if (diff.cells.length || diff.other || (failure.unconfirmed && this.storage?.unconfirmed?.create)) this.failure = { ...failure, cells: diff.cells, other: diff.other, added: diff.added, ops };
    else { this.failure = null; this.saveState = this.pendingSaves ? "saving" : "saved"; this.saveError = ""; }
    if (lost) kept.push(...this.keptOperations(failure, "live"));
    window.dispatchEvent(new CustomEvent("jarc-save", {detail:this.saveState}));
    if (kept.length) window.dispatchEvent(new CustomEvent("jarc-kept-edits", { detail: { entries: kept } }));
  }

  // Applies what the server reported after a save (resource mode): temporary IDs replaced by server IDs, and, after
  // a conflict, the latest server copy of what changed. Applied to the visible state, the last saved state, a
  // pending failed save and the undo history, so all of them keep referring to the same server records.
  applyReconcile(reconcile) {
    if (!reconcile || reconcile.empty) return;
    const fix = (text) => { const state = JSON.parse(text); reconcile.applyTo(state); return JSON.stringify(state); };
    this.selected = new Set([...this.selected].map((id) => reconcile.id(id))); // before adoptState, which drops selected IDs no row has
    const live = this.toStorageState(); reconcile.applyTo(live); this.adoptState(JSON.stringify(live));
    if (reconcile.ids.size || reconcile.merges.length) {
      // Every copy of the undo history: the live one, redo, and those a rollback or Retry brings back. They share entries: each is fixed once.
      const fixed = new Map();
      const fixHistory = (list) => (list || []).map((entry) => {
        if (fixed.has(entry)) return fixed.get(entry);
        const state = { data: { workspaces: JSON.parse(entry.workspaces) }, user: { currentWorkspaceId: entry.currentWorkspaceId, currentBoardId: entry.currentBoardId } };
        reconcile.applyTo(state, { idsOnly: true });
        const next = { ...entry, workspaces: JSON.stringify(state.data.workspaces), currentWorkspaceId: state.user.currentWorkspaceId, currentBoardId: state.user.currentBoardId };
        fixed.set(entry, next); fixed.set(next, next); return next;
      });
      this.history = fixHistory(this.history); this.future = fixHistory(this.future);
      if (this.persisted) this.persisted = { ...this.persisted, history: fixHistory(this.persisted.history) };
      if (this.failure) this.failure = { ...this.failure, history: fixHistory(this.failure.history) };
      // A save still running took its state before this: when it succeeds, that state gets the same IDs and cells (withLoadsSince).
      this.loadSeq = (this.loadSeq || 0) + 1;
      if (this.pendingSaves > 0) (this.loadLog ||= []).push({ seq: this.loadSeq, fixHistory, fix: (text) => { const state = JSON.parse(text); reconcile.applyTo(state, { idsOnly: true }); return JSON.stringify(state); } });
    }
    if (this.persisted) this.persisted = { ...this.persisted, text: fix(this.persisted.text) };
    if (this.failure) this.failure = { ...this.failure, text: fix(this.failure.text) };
    for (const [from, to] of reconcile.ids) this.idAliases.set(from, to);
    if (this.activeSavedViewId !== null) this.activeSavedViewId = reconcile.id(this.activeSavedViewId);
    if (reconcile.ids.size) window.dispatchEvent(new CustomEvent("jarc-ids-changed"));
  }

  // ---- Per-board record loading (resource mode). Local and transitional modes have every record already.
  boardLoadState(boardId = this.board?.id) {
    if (this.boardLoading[boardId]) return { state: this.boardLoading[boardId] };
    return this.storage.boardLoadState?.(boardId) || { state: "full" };
  }
  // Active (non-archived) record count for lists: counted from loaded records, or the server's count before loading.
  boardRecordCount(board) {
    const live = this.liveRecordCounts?.get(String(board.id)); // an import is filling this board: the server's count, even if the board was loaded earlier
    if (live !== undefined) return live;
    const state = this.boardLoadState(board.id).state;
    return state === "full" || board.recordCount === undefined ? (board.records || []).filter((r) => !r.archived).length : board.recordCount;
  }
  // The server's count for a board an import is filling. live: keep using it while the import is unfinished. Not saved anywhere, and never sent back.
  noteBoardCount(board, count, live) {
    board.recordCount = count;
    this.liveRecordCounts ||= new Map();
    if (live) this.liveRecordCounts.set(String(board.id), count); else this.liveRecordCounts.delete(String(board.id));
    this.storage?.adapter?.noteBoardCount?.(this.serverId(board.id), count);
  }
  async ensureBoardRecords(boardId, { more = false } = {}) {
    if (!this.storage.loadBoard || !boardId) return;
    const current = this.boardLoadState(boardId).state;
    if (current === "loading" || (["full", "partial", "cached"].includes(current) && !more)) return;
    this.boardLoading[boardId] = "loading";
    window.dispatchEvent(new CustomEvent("jarc-board-status", { detail: { boardId } }));
    try {
      const loaded = await this.storage.loadBoard(boardId, { more });
      delete this.boardLoading[boardId];
      this.mergeLoadedRecords(boardId, loaded);
      // The board's saved copy in this browser is showing: the server's copy is fetched at once (AppController.revalidateBoard).
      if (loaded.state === "cached") window.dispatchEvent(new CustomEvent("jarc-board-revalidate", { detail: { boardId } }));
      this.scheduleEviction();
      // Searching beyond what's loaded depends on the server's search index, so ask once a board is only partly loaded.
      if (this.boardLoadState(boardId).state === "partial") await this.askBoardSearch();
    } catch (error) {
      this.boardLoading[boardId] = "error";
      const failure = StorageError.describe(error);
      this.boardLoadError = failure.message; this.boardLoadErrorCode = failure.code;
    }
    window.dispatchEvent(new CustomEvent("jarc-board-status", { detail: { boardId } }));
  }
  // ---- Conditions saved with a view (the same rules as the server's domain/record-filter.js). A column deleted since
  // the view was saved simply drops out of its conditions.
  get liveViewFilter(){
    const f=this.viewFilter; if(!f||!this.board)return null;
    // Kept while neither the conditions nor the board's columns change (it's read on every redraw and every query).
    const sig=this.board.columns.map((c)=>`${c.key}:${c.type}`).join("\u0001");
    if(this.liveFilterCache&&this.liveFilterCache.f===f&&this.liveFilterCache.sig===sig)return this.liveFilterCache.out;
    const keys=new Set(this.board.columns.map((c)=>c.key));
    // Nested groups (up to the server's depth) are kept; a group left with nothing drops out.
    const node=(n)=>{const rules=(n.rules||[]).filter((r)=>keys.has(r.key)),groups=(n.groups||[]).map(node).filter(Boolean);return rules.length||groups.length?{op:n.op,rules,...(groups.length?{groups}:{})}:null;};
    const out=node(f);
    this.liveFilterCache={f,sig,out};
    return out;
  }
  // S0-B (X2): a condition on a Connect / Mirror column this reader can't open is never evaluated, here or on the server (which
  // refuses it). The view then shows a refusal instead of records: { state: "refused", scope: "view" | "filter", key, label },
  // or { state: "checking" } while the server hasn't yet said which columns are restricted; null when nothing is in the way.
  // The conditions themselves are kept as they are (never stripped), so saving the view keeps them too.
  viewAccess(){
    const board=this.board;if(!board)return null;
    const rel=new Map((board.columns||[]).filter((c)=>c.type==="connect"||c.type==="mirror").map((c)=>[c.key,c]));if(!rel.size)return null;
    const viewKeys=[],walk=(n)=>{for(const r of n?.rules||[])if(rel.has(r.key))viewKeys.push(r.key);(n?.groups||[]).forEach(walk);};
    walk(this.liveViewFilter);
    const filterKeys=this.columnFilter&&rel.has(this.columnFilter.key)?[this.columnFilter.key]:[];
    if(!viewKeys.length&&!filterKeys.length)return null;
    // m-3 (review 32b, Connect on): a saved view's or a filter's condition on a Mirror column is refused the same safe way (no
    // records under the view's name), whatever the reader can open.
    if(this.connectOn===true){const mirror=(keys,scope)=>{const key=keys.find((k)=>rel.get(k)?.type==="mirror");return key?{state:"refused",scope,key,label:String(rel.get(key).label||key),reason:"mirror"}:null;};const m=mirror(viewKeys,"view")||mirror(filterKeys,"filter");if(m)return m;}
    const id=String(board.id),known=this.storage?.restrictedColumns?.(board.id)??null,related=this.relatedState().access.get(id)?.restricted,refused=this.refusedFilterKeys?.get(id);
    const restricted=new Set([...(known||[]),...(related||[]),...(refused||[])]);
    const hit=(keys,scope)=>{const key=keys.find((k)=>restricted.has(k));return key?{state:"refused",scope,key,label:String(rel.get(key).label||key)}:null;};
    // T1: the toolbar's and column header's filters are conditions too. One the open view has saved is the view's ("This view
    // filters on…"); one added on this screen (or on Main Table) is a filter ("You can't filter by…", with Clear filters).
    const own=new Set(),mark=(n)=>{for(const r of n?.rules||[])own.add(r.key);(n?.groups||[]).forEach(mark);};
    const lifted=this.activeView?this.liftLegacy(this.activeView):null;
    if(lifted)mark(lifted.filter);
    // An older column filter the open view saved (kept as its own setting, owner decision) is the view's too.
    const ownCf=lifted?.columnFilter?.key;
    return hit(viewKeys.filter((k)=>own.has(k)),"view")||hit(viewKeys.filter((k)=>!own.has(k)),"filter")||hit(filterKeys.filter((k)=>k===ownCf),"view")||hit(filterKeys,"filter")||(known===null&&!related?{state:"checking"}:null);
  }
  // The server refused a filter on this column for this reader (StorageError.filterDetails): remembered for the board.
  noteRefusedFilter(boardId,key){const id=String(boardId),m=(this.refusedFilterKeys||=new Map());m.set(id,new Set([...(m.get(id)||[]),key]));}
  // ---- T3 multi-level sort: up to SORT_LEVELS levels. One level is kept as sortKey / sortDirection (every release reads it); two or
  // more as the view's orderBy (read since before 678a543), with sortKey / sortDirection = the first level for older readers.
  // On Main Table the sort lasts for this session only, and it NEVER writes the board's shared manualOrder setting.
  static SORT_LEVELS = 4;
  get sortableColumns(){return (this.board?.columns||[]).filter((c)=>c.type!=="group"&&c.type!=="mirror");}
  get sortLevels(){
    const live=this.liveOrderBy;if(live)return live.filter((s)=>s.key!=="position").map(({key,dir})=>({key,dir:dir==="asc"?"asc":"desc"}));
    if(this.sortKey&&!this.manualSort&&(this.board?.columns||[]).some((c)=>c.key===this.sortKey))return [{key:this.sortKey,dir:this.sortDirection==="asc"?"asc":"desc"}];
    return [];
  }
  // levels: [{ key, dir }] → { ok } or { error } (nothing changes then). Unknown columns are refused; a column may appear once.
  setSortLevels(levels){
    const keys=new Set(this.sortableColumns.map((c)=>c.key)),list=(levels||[]).map((s)=>({key:String(s?.key||""),dir:s?.dir==="asc"?"asc":"desc"}));
    if(list.length>BoardModel.SORT_LEVELS)return {error:`A sort can have at most ${BoardModel.SORT_LEVELS} levels.`};
    if(list.some((s)=>!keys.has(s.key)))return {error:"Choose a column for every sort level."};
    if(new Set(list.map((s)=>s.key)).size!==list.length)return {error:"Each column can be used once in a sort."};
    if(JSON.stringify(list)===JSON.stringify(this.sortLevels))return {ok:true,changed:false};
    this.selected?.clear?.();
    if(!list.length){this.viewOrderBy=null;this.sortKey="";this.sortDirection="desc";this.manualSort=this.activeView?false:Boolean(this.board?.manualOrder);return {ok:true,changed:true};}
    const saved=this.activeView?.orderBy; // a view that already keeps an orderBy keeps that form, so one level isn't "changed" by its shape
    this.viewOrderBy=list.length>1||Array.isArray(saved)?list:null;
    this.sortKey=list[0].key;this.sortDirection=list[0].dir;this.manualSort=false;
    return {ok:true,changed:true};
  }
  get liveOrderBy(){const keys=new Set([...(this.board?.columns||[]).map((c)=>c.key),"createdAt","updatedAt","position"]);const list=(this.viewOrderBy||[]).filter((s)=>keys.has(s.key)&&!this.isConvertingColumn(s.key));return list.length?list:null;}
  static filterTokens(text){return String(text).split(", ").map((t)=>t.trim());}
  matchesFilterRule(row,rule){
    if(this.isConvertingColumn(rule.key))return true; // paused while the column converts (mixed old/new cells); the server does the same
    const raw=row[rule.key], list=Array.isArray(raw)?raw.map(String):raw===null||raw===undefined?[]:[String(raw)], text=list.join(", "), values=rule.values||[];
    const has=(v)=>v===""?text==="":list.includes(v);
    const tokens=()=>list.flatMap((t)=>BoardModel.filterTokens(t));
    const token=(v)=>v===""?text==="":list.includes(v)||text===v||tokens().includes(v)||list.some((t)=>t.startsWith(v+", ")||t.endsWith(", "+v)||t.includes(", "+v+", "));
    switch(rule.cmp){
      case "in":return values.some(has);
      case "notIn":return !values.some(has);
      case "contains":return values.some((v)=>list.some((t)=>t.toLowerCase().includes(v.toLowerCase())));
      case "notContains":return !values.some((v)=>list.some((t)=>t.toLowerCase().includes(v.toLowerCase())));
      case "empty":return text==="";
      case "notEmpty":return text!=="";
      case "anyToken":return values.some(token);
      case "noToken":return !values.some(token);
      // The same answers as the server (domain/record-filter.js), so a board filtered here and one filtered there agree.
      case "equalsText":{const v=String(values[0]??"").trim().toLowerCase();return list.some((t)=>t.toLowerCase()===v);}
      case "notEqualsText":{const v=String(values[0]??"").trim().toLowerCase();return !list.some((t)=>t.toLowerCase()===v);}
      case "startsWith":return list.some((t)=>t.toLowerCase().startsWith(String(values[0]??"").toLowerCase()));
      case "endsWith":return list.some((t)=>t.toLowerCase().endsWith(String(values[0]??"").toLowerCase()));
      case "gt":case "lt":case "eq":case "gte":case "lte":case "between":{
        const n=BoardModel.asNumber(raw);
        // gt / lt as the server has always answered them: an empty cell (or a list holding an empty entry) never matches; any
        // other non-number counts as below every number, so it matches "lt" and never "gt".
        if(n===null&&(rule.cmp==="gt"||rule.cmp==="lt")){const filled=Array.isArray(raw)?!raw.some((v)=>v===""||v===null):raw!==""&&raw!==null&&raw!==undefined;return rule.cmp==="lt"&&filled;}
        if(n===null)return false; // the newer comparisons: empty cells, words and lists never count as a number
        const a=Number(values[0]),b=Number(values[1]);
        return {gt:n>a,lt:n<a,eq:n===a,gte:n>=a,lte:n<=a,between:n>=a&&n<=b}[rule.cmp];
      }
      case "ne":return BoardModel.asNumber(raw)!==Number(values[0]);
      case "before":return list.some((t)=>t!==""&&t<String(values[0]));
      case "after":return list.some((t)=>t>String(values[0]));
      case "onOrAfter":return list.some((t)=>t>=String(values[0]));
      case "dateRange":{const from=String(values[0]),to=String(values[1]??values[0]);return list.some((t)=>t>=from&&t<=to);}
      case "checked":return raw===true||raw==="true";
      case "unchecked":return !(raw===true||raw==="true");
      case "never":return false;
      default:return true;
    }
  }
  // ---- Advanced filters: the same numbers, dates and "me" as the server (domain/record-filter.js). ----
  static FILTER_TIME_ZONE="Asia/Manila";
  // A cell as a number, as MongoDB's $convert to a double: numbers, base-10 numeric text, booleans as 1/0; anything else null.
  static asNumber(v){if(typeof v==="number")return Number.isFinite(v)?v:null;if(typeof v==="boolean")return v?1:0;if(typeof v==="string"&&/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(v))return Number(v);return null;}
  static dayIn(now=new Date(),timeZone=BoardModel.FILTER_TIME_ZONE){const fmt=timeZone===BoardModel.FILTER_TIME_ZONE?(BoardModel.dayFormat||=new Intl.DateTimeFormat("en-US",{timeZone,year:"numeric",month:"2-digit",day:"2-digit"})):new Intl.DateTimeFormat("en-US",{timeZone,year:"numeric",month:"2-digit",day:"2-digit"});const p=Object.fromEntries(fmt.formatToParts(now).map((x)=>[x.type,x.value]));return `${p.year}-${p.month}-${p.day}`;}
  // Today, worked out at most once a second (a filter is checked against every row).
  static today(){const now=Date.now();if(!BoardModel.todayAt||now-BoardModel.todayAt>1000){BoardModel.todayValue=BoardModel.dayIn(new Date(now));BoardModel.todayAt=now;}return BoardModel.todayValue;}
  static addDays(day,n){const d=new Date(`${day}T00:00:00Z`);d.setUTCDate(d.getUTCDate()+n);return d.toISOString().slice(0,10);}
  static presetRange(preset,n,today){
    const A=BoardModel.addDays,d=new Date(`${today}T00:00:00Z`),monday=A(today,-((d.getUTCDay()+6)%7));
    const month=(offset,end)=>new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+offset+(end?1:0),end?0:1)).toISOString().slice(0,10);
    return {today:[today,today],yesterday:[A(today,-1),A(today,-1)],tomorrow:[A(today,1),A(today,1)],thisWeek:[monday,A(monday,6)],lastWeek:[A(monday,-7),A(monday,-1)],nextWeek:[A(monday,7),A(monday,13)],thisMonth:[month(0),month(0,true)],lastMonth:[month(-1),month(-1,true)],nextMonth:[month(1),month(1,true)],pastDays:[A(today,-n),today],nextDays:[today,A(today,n)]}[preset]||[today,today];
  }
  // The view's conditions made concrete for this reading: periods → dates from today; "@me" on a People column → this person
  // (this.me, set from the server session) or, when unknown, a condition matching nothing. Sent to the server unresolved.
  resolveFilter(filter,today=BoardModel.dayIn()){
    const cols=new Map((this.board?.columns||[]).map((c)=>[c.key,c]));
    const rule=(r)=>{
      if(r.cmp==="datePreset")return {key:r.key,cmp:"dateRange",values:BoardModel.presetRange(r.values?.[0],Number(r.values?.[1]||0),today)};
      if(cols.get(r.key)?.type==="owner"&&["in","notIn","anyToken","noToken"].includes(r.cmp)&&(r.values||[]).includes("@me"))return /^user:[0-9a-f]{24}$/.test(String(this.me||""))?{...r,values:r.values.map((v)=>v==="@me"?this.me:v)}:{key:r.key,cmp:"never"};
      return r;
    };
    const node=(n)=>({op:n.op,rules:(n.rules||[]).map(rule),...(n.groups?{groups:n.groups.map(node)}:{})});
    return node(filter);
  }
  matchesFilterNode(row,node){const parts=[...(node.rules||[]).map((r)=>this.matchesFilterRule(row,r)),...(node.groups||[]).map((g)=>this.matchesFilterNode(row,g))];return node.op==="or"?parts.some(Boolean):parts.every(Boolean);}
  // A test for one row against the view's conditions, worked out once per redraw (visibleRows) rather than per row. The
  // resolved conditions are kept while the conditions (liveViewFilter is cached, so the same object), the day and the
  // reader stay the same: a new day or another reader resolves them again; editing or switching views gives a new object.
  viewFilterMatcher(){
    const f=this.liveViewFilter;if(!f)return ()=>true;
    const today=BoardModel.today(),me=this.me||"",c=this.resolvedFor;
    if(!c||c.f!==f||c.today!==today||c.me!==me)this.resolvedFor={f,today,me,resolved:this.resolveFilter(f,today)};
    const resolved=this.resolvedFor.resolved;
    return (row)=>this.matchesFilterNode(row,resolved);
  }
  matchesViewFilter(row){return this.viewFilterMatcher()(row);}
  // What the board shows right now, as one query for the server: the view's conditions, the toolbar's filters, the search
  // text and the sort. A large board always asks the server, so every record counts whether it's loaded here or not.
  serverQuery(){
    const rules=[], cf=this.columnFilter, today=new Date().toISOString().slice(0,10);
    if(this.status!=="All"&&this.statusColumn)rules.push({key:this.statusColumn.key,cmp:"in",values:[this.status]});
    if(this.personFilter&&this.ownerColumn)rules.push({key:this.ownerColumn.key,cmp:"in",values:[this.personFilter]});
    if(cf&&this.board.columns.some((c)=>c.key===cf.key)){
      const v=cf.value, one=[String(v??"")], map={in:["in",(Array.isArray(v)?v:[v]).map(String)],checked:["in",["true"]],unchecked:["notIn",["true"]],contains:["contains",one],equals:["equalsText",one],eq:["in",one],gt:["gt",one],lt:["lt",one],on:["in",one],before:["before",one],after:["after",one],empty:["empty"],"not-empty":["notEmpty"]}[cf.op];
      if(map)rules.push({key:cf.key,cmp:map[0],...(map[1]?{values:map[1]}:{})});
    }
    if(this.quickFilter==="mine"&&this.ownerColumn){const mine=[this.me,this.profile.initials,this.profile.name,this.profile.email].filter(Boolean).map(String);rules.push({key:this.ownerColumn.key,cmp:"in",values:mine.length?mine:["-"]});}
    if(this.quickFilter==="due"&&this.dueColumn()?.key)rules.push({key:this.dueColumn().key,cmp:"dateRange",values:[today,new Date(Date.now()+7*86400000).toISOString().slice(0,10)]});
    if(this.quickFilter==="recent")rules.push({key:"updatedAt",cmp:"onOrAfter",values:[new Date(Date.now()-7*86400000).toISOString()]});
    // Searching for an exact Record ID finds that record, whatever the board's search index holds.
    const text=this.query.trim(), byId=this.serverBacked&&BoardModel.isRecordId(text), sortKey=this.sortKey||this.sortColumn?.key;
    if(byId)rules.push({key:BoardModel.RECORD_ID,cmp:"in",values:[text.toLowerCase()]});
    const order=this.liveOrderBy||(!this.manualSort&&sortKey&&!this.isConvertingColumn(sortKey)&&(this.board.columns.some((c)=>c.key===sortKey)||(sortKey===BoardModel.RECORD_ID&&this.serverBacked))?[{key:sortKey,dir:this.sortDirection==="asc"?"asc":"desc"}]:[{key:"position",dir:"asc"}]);
    return {filter:this.liveViewFilter,also:rules.length?{op:"and",rules}:null,q:!byId&&text.length>=2&&this.boardSearchAvailable?text.slice(0,100):null,orderBy:[{key:"pinned",dir:"desc"},...order].slice(0,1+BoardModel.SORT_LEVELS),archived:Boolean(this.showArchived)};
  }
  // After the current render, and once for several changes together.
  // group: only this group's rows changed (a page arrived). Anything else means the whole screen.
  statusChanged(group){
    const only=group===undefined?null:(this.statusGroups===undefined||this.statusGroups?new Set([...(this.statusGroups||[]),group]):null);
    this.statusGroups=only;
    clearTimeout(this.statusTimer);
    this.statusTimer=setTimeout(()=>{const groups=this.statusGroups;this.statusGroups=undefined;window.dispatchEvent(new CustomEvent("jarc-server-view",{detail:{boardId:this.board?.id,groups:groups?[...groups]:null}}));},16);
  }
  // Sections by group, unless this layout shows one flat list (other layouts, Group by, archived records).
  get serverViewFlat(){return this.currentView!=="table"||Boolean(this.groupByColumn)||Boolean(this.showArchived)||!this.board?.groups?.length;}
  // Which optional features this server has switched on. Hidden unless the server says so, including when it can't be asked; this
  // only decides what's shown, since the server's routes are what enforce it.
  async loadFeatures(){try{this.features=(await this.storage.features()).features||{};}catch{this.features={};}}
  // Called before each render: starts a new query when what's shown has changed. Text search waits for a pause in typing.
  // Asked again while unavailable (at most every 15 s): the index is unavailable only until the server has verified it, shortly after a start.
  async askBoardSearch(){
    if(this.boardSearchAvailable===true||Date.now()-(this.boardSearchAskedAt||0)<15000)return;
    this.boardSearchAskedAt=Date.now();
    try{this.boardSearchAvailable=Boolean((await this.storage.searchStatus()).boardSearch);}catch{this.boardSearchAvailable=false;}
  }
  syncServerQuery(){
    const boardId=this.board?.id;
    if(this.screen!=="board"||!boardId||!this.storage.canFilterOnServer||this.boardLoadState(boardId).state!=="partial"){this.serverView=null;return;}
    if(this.viewAccess()){this.serverView=null;clearTimeout(this.serverViewTimer);this.pendingServerKey=null;return;} // S0-B: refused or still checking: nothing is asked for
    if(this.boardSearchAvailable!==true&&this.query.trim().length>=2)this.askBoardSearch().then(()=>{if(this.boardSearchAvailable===true){this.syncServerQuery();this.statusChanged?.();}});
    const query=this.serverQuery(), flat=this.serverViewFlat, key=JSON.stringify([boardId,query,flat,BoardModel.today()]); // a new day (Manila) asks again: "today", "this week"... have moved
    if(this.serverView?.key===key||this.pendingServerKey===key)return;
    const typing=this.serverView&&JSON.stringify([boardId,{...query,q:null},flat])===JSON.stringify([boardId,{...this.serverView.query,q:null},this.serverView.flat]);
    clearTimeout(this.serverViewTimer); this.pendingServerKey=key;
    if(typing){this.serverViewTimer=setTimeout(()=>this.startServerView(boardId,key,query,flat),300);return;}
    this.startServerView(boardId,key,query,flat);
  }
  // known: rows already here; rows that arrive later without coming from this query (a new record) still show.
  async startServerView(boardId,key,query,flat){
    this.pendingServerKey=null;
    const token=(this.serverViewToken=(this.serverViewToken||0)+1);
    this.serverView={key,query,flat,token,known:new Set(this.rows.map((r)=>String(r.id))),order:new Map(),perGroup:new Map(),total:null,groups:{},error:false};
    this.statusChanged();
    try{
      const count=await this.storage.countFiltered(boardId,query);
      if(token!==this.serverViewToken)return;
      this.serverView.total=count.total; this.serverView.groups=count.groups;
      if(flat)await this.loadServerPage(null);
    }catch(error){
      if(token!==this.serverViewToken)return;
      const refused=error?.details?.reason==="restricted-filter"?error.details.field:null;
      if(refused){this.noteRefusedFilter(boardId,refused);this.serverView=null;} // shown as the view's refusal (viewAccess), never as unfiltered records
      else this.serverView.error=true;
    }
    if(token===this.serverViewToken)this.statusChanged();
  }
  // The next page for one group (null: the flat list). Asked for by the scroll position; never more than one at a time per group.
  async loadServerPage(group,{limit=100}={}){
    const view=this.serverView, boardId=this.board?.id; if(!view||view.error)return false;
    const name=group===null?"\u0000flat":group, entry=view.perGroup.get(name)||{cursor:null,done:false,loading:false,count:0};
    if(entry.done||entry.loading)return false;
    entry.loading=true; view.perGroup.set(name,entry);
    try{
      const page=await this.storage.loadFiltered(boardId,{...view.query,...(group===null?{}:{group}),cursor:entry.cursor,limit});
      if(view.token!==this.serverViewToken)return false;
      // The server's order changed under this view (a conversion paused or restored a sort, review 34 P5): start the view
      // again from its first page (count + pages), so its rows are never a mix of two orders. Never shown as an error.
      if(page.restarted&&entry.cursor){entry.loading=false;this.startServerView(boardId,view.key,view.query,view.flat);return false;}
      this.addServerPage(boardId,page);
      page.ids.forEach((id)=>{if(!view.order.has(String(id)))view.order.set(String(id),view.order.size);});
      entry.cursor=page.nextCursor; entry.done=!page.nextCursor; entry.count+=page.ids.length; entry.loading=false;
      this.statusChanged(group===null||(entry.done&&this.textHereOnly)?undefined:name); // a group searched to its end may now hide: the whole board
      return true;
    }catch{ entry.loading=false; if(view.token===this.serverViewToken){view.error=true;this.statusChanged();} return false; }
  }
  groupHasMore(name){const v=this.serverView;if(!v||v.total===null||v.error||v.flat)return false;const e=v.perGroup.get(name);return !e?.done&&(v.groups[name]??0)>(e?.count||0);}
  addServerPage(boardId,{records}){const known=new Set((this.board?.records||[]).map((r)=>String(r.id))),fresh=records.filter((r)=>!known.has(String(r.id)));if(fresh.length)this.mergeLoadedRecords(boardId,{records:fresh,activity:null});}
  // Everything matching, in order, for an export: read page by page and handed on without being kept here, so a board of any size
  // is fine. A row is passed on once, even if an edit moves it while this runs. Any failure stops it, so nothing is partly delivered.
  // Search text the server didn't take (while its search index isn't in use) is applied here, with the same rule as the screen.
  // → how many rows were passed on.
  async eachMatchingPage(onRows){
    const view=this.serverView, seen=new Set(), text=view.query.q?"":this.query.trim().toLowerCase(); let cursor=null, sent=0;
    const wanted=(r)=>!text||this.board.columns.some((c)=>this.valueText(c,r[c.key]).toLowerCase().includes(text));
    do{const page=await this.storage.loadFiltered(this.board.id,{...view.query,cursor,limit:200});const rows=page.records.filter((r)=>!seen.has(String(r.id))&&seen.add(String(r.id))).filter(wanted);sent+=rows.length;onRows(rows,seen.size);cursor=page.nextCursor;}while(cursor);
    return sent;
  }
  // Select all acts through loaded rows, so it loads what's still on the server, up to what one batch can act on.
  // → true when complete, false when too many, "changed" when the query changed meanwhile (a live reload).
  async completeServerView(max=BoardModel.SELECT_ALL_LIMIT){
    const view=this.serverView; if(!view)return true;
    if(view.total>max)return false;
    const rows=[]; let cursor=null;
    do{const page=await this.storage.loadFiltered(this.board.id,{...view.query,cursor,limit:200});if(view.token!==this.serverViewToken)return "changed";if(page.restarted&&cursor){this.startServerView(this.board.id,view.key,view.query,view.flat);return "changed";}rows.push(...page.records);page.ids.forEach((id)=>{if(!view.order.has(String(id)))view.order.set(String(id),view.order.size);});cursor=page.nextCursor;}while(cursor);
    // Rows an earlier page read that a column change's re-read left older meanwhile are read again first (resource mode).
    const current=this.storage.adapter?.currentLoaded?await this.storage.adapter.currentLoaded(this.board.id,rows):rows;
    if(view.token!==this.serverViewToken)return "changed";
    this.addServerPage(this.board.id,{records:current});
    for(const name of [...Object.keys(view.groups),"\u0000flat"])view.perGroup.set(name,{cursor:null,done:true,loading:false,count:view.groups[name]||rows.length});
    return true;
  }
  get serverViewComplete(){const v=this.serverView;return !v||(v.total!==null&&v.order.size>=v.total);}
  // Rows kept in reserve below a group's loaded rows for those still on the server (the view leaves them out while a search
  // applied here shows nothing at all: BoardGroups.boardGroupsView, searchEmpty).
  groupReservedRows(name,shown){return this.groupHasMore(name)?Math.max(0,this.groupDisplayCount(name,shown)-shown-1):0;}
  // Search text the server isn't given (its search index is off, or one letter): applied to the loaded rows here only, so the
  // server's counts don't count it.
  get textHereOnly(){const v=this.serverView,text=this.query.trim();return Boolean(v&&text&&!v.query.q&&!(this.serverBacked&&BoardModel.isRecordId(text)));}
  get serverPageLoading(){const v=this.serverView;return Boolean(v&&[...v.perGroup.values()].some((e)=>e.loading));}
  // Searched here to the end: every page of the group has arrived (not loading, not failed), so its matches are all shown.
  groupSearchedEmpty(name){const v=this.serverView;return Boolean(v&&this.textHereOnly&&!v.error&&v.total!==null&&!v.flat&&!this.groupHasMore(name));}
  // Such a search that shows nothing yet, while pages are still to come: the loaded records the text has been checked against (all
  // of them, again, after the text changes), and the view's total, already shown in the records indicator, only when it is
  // consistent with them (else null: a count from before records were added or removed). null when not searching (the count not
  // in yet, an error, searched to the end). Reads only what is here: it never asks the server for anything.
  get searchProgress(){const v=this.serverView;if(!v||!this.textHereOnly||v.error||v.total===null||v.flat||!(this.serverPageLoading||this.activeGroups.some((g)=>this.groupHasMore(g))))return null;const checked=this.rowsBeforeText().length;return {checked,total:checked<=v.total?v.total:null};}
  // Such a search has an answer once the count is in and nothing failed (each group's own end: groupSearchedEmpty).
  get searchSettled(){const v=this.serverView;return Boolean(v&&!v.error&&v.total!==null);}
  // The group's count: every matching record on the server, plus rows added here since.
  groupDisplayCount(name,shown){const v=this.serverView;return v&&v.total!==null?Math.max(v.groups[name]??0,shown):shown;}
  // Keeps the totals right after edits here or by colleagues.
  scheduleViewCount(){
    if(!this.serverView||this.viewCountTimer)return;
    this.viewCountTimer=setTimeout(async()=>{this.viewCountTimer=null;const v=this.serverView;if(!v||v.total===null)return;try{const c=await this.storage.countFiltered(this.board.id,v.query);if(this.serverView===v){v.total=c.total;v.groups=c.groups;this.statusChanged();}}catch{}},800);
  }
  // A live reload replaced the board's loaded rows, which drops rows a view or a search fetched from further along: fetch
  // the view again and forget selected rows that are gone, so totals and selections never quietly go wrong.
  afterBoardReload(boardId){
    if(String(this.board?.id)!==String(boardId))return;
    const wanted=[...(this.selected||[])];
    this.serverView=null;this.syncServerQuery();
    const keep=(ids)=>{for(const id of wanted)if(ids.has(id))this.selected.add(id);else this.selected.delete(id);};
    if(!wanted.length||!this.serverView){keep(new Set(this.rows.map((r)=>r.id)));return;}
    // A selection can reach rows the reload dropped: load them again, and keep every selected row that still exists.
    (async()=>{let done="changed";for(let i=0;i<3&&done==="changed";i+=1)done=await this.completeServerView().catch(()=>false);keep(new Set(this.rows.map((r)=>r.id)));this.statusChanged();})();
  }
  setViewFilter(filter){this.viewFilter=filter;this.selected?.clear?.();}
  // Adds loaded server records to the board in every copy of the state (visible, saved, failed, undo history), so
  // an undo or rollback never "forgets" records and asks the server to delete them.
  mergeLoadedRecords(boardId, { records, activity }) {
    const merge = (workspaces) => {
      const board = workspaces.flatMap((w) => w.boards).find((b) => b.id === boardId);
      if (!board) return;
      const known = new Set((board.records || []).map((r) => String(r.id)));
      board.records = [...(board.records || []), ...records.filter((r) => !known.has(String(r.id))).map((r) => JSON.parse(JSON.stringify(r)))];
      if (activity) board.activity = JSON.parse(JSON.stringify(activity));
    };
    const fix = (text) => { const state = JSON.parse(text); merge(state.data.workspaces); return JSON.stringify(state); };
    const fixed = new Map(); // the saved state's history shares its entries with the live history: each is fixed once
    const fixHistory = (list) => list.map((entry) => { if (fixed.has(entry)) return fixed.get(entry); const workspaces = JSON.parse(entry.workspaces); merge(workspaces); const next = { ...entry, workspaces: JSON.stringify(workspaces) }; fixed.set(entry, next); fixed.set(next, next); return next; });
    const live = this.toStorageState(), manualSort = this.manualSort; merge(live.data.workspaces); this.adoptState(JSON.stringify(live)); this.manualSort = manualSort; // new rows don't change how the board is sorted
    // The undo history kept with the saved and failed states gets the rows too: a rollback restores that history.
    this.persisted = { text: fix(this.persisted.text), history: fixHistory(this.persisted.history || []) };
    if (this.failure) this.failure = { ...this.failure, text: fix(this.failure.text), history: fixHistory(this.failure.history || []) };
    this.history = fixHistory(this.history);
    // Resource mode: the board has these rows from now on, so saves whose state is taken from now on count them (a save that
    // started before never had them and doesn't read them as removed — ResourceApiAdapter.syncRecords).
    if (this.workspaces.some((w) => w.boards.some((b) => b.id === boardId))) this.storage?.adapter?.noteShown?.(records.map((r) => r.id));
    // A save still running started before these rows arrived: when it succeeds they are added to what it saved (withLoadsSince).
    this.loadSeq = (this.loadSeq || 0) + 1;
    if (this.pendingSaves > 0) (this.loadLog ||= []).push({ seq: this.loadSeq, fix, fixHistory });
  }
  // The state a save stored, with every record load and server ID since it started (seq > since) added. The log is emptied once no save runs.
  withLoadsSince(since, saved) {
    const loads = (this.loadLog || []).filter((entry) => entry.seq > since);
    return loads.reduce((acc, entry) => ({ text: entry.fix(acc.text), history: entry.fixHistory(acc.history) }), saved);
  }
  // User-triggered Retry: re-applies everything that failed to save (including later changes made before the failure
  // was reported) and saves once more. Without a pending failure it simply saves the current state.
  // auto: the app's own retry after reconnecting (AppController.afterReconnect), sent as background (MINOR-4: it never extends the
  // idle session); a manual Retry is always auto: false, even after a failed automatic one.
  retryFailedSave({ auto = false } = {}) {
    const failure = this.failure;
    const marked = auto === true ? { auto: true } : {};
    // Newer changes are still being saved. The failed state doesn't have them, so re-applying it now would take them back (or delete
    // the new records in them). They decide first: saved, they replace the failure (supersedeFailure); refused, theirs is offered.
    if (failure && this.pendingData > 0) return this.lastSave.then(() => (this.failure === failure ? this.retryFailedSave({ auto }) : !this.failure));
    if (!failure) return this.save({ op: "saveState", reason: "retry", ...marked });
    this.failure = null; this.retriedPartial = Boolean(failure.partial); this.retriedUnconfirmed = Boolean(failure.unconfirmed || failure.partial || failure.unsure); // see rollback (unsendable)
    this.adoptState(failure.text);
    this.history = failure.history.slice();
    const { auto: previous, ...change } = failure.change; // a failed automatic retry's mark never carries over to the next attempt
    return this.save({ ...change, retry: true, ...marked });
  }
  // Used after a pessimistic (busy-button) operation fails: the dialog reports it and the user retries from there.
  // New records and cell values queued behind the refused change were never sent and go with it: what was typed is copied to the kept
  // list (not the cells of the column the refused change was about, which it had rewritten itself).
  discardFailedSave() {
    const column = this.failure?.change?.columnKey, kept = this.keptCellsOf(this.failure, { reason: "queued" }).filter((e) => !e.operation && (e.newRecord || (column && e.field !== column)));
    this.failure = null; this.saveState = "saved"; this.saveError = "";
    if (kept.length) window.dispatchEvent(new CustomEvent("jarc-kept-edits", { detail: { entries: kept } }));
    window.dispatchEvent(new CustomEvent("jarc-save", {detail:"saved"}));
  }
  // Resolves true when every save started so far has succeeded.
  async whenSaved() { await this.lastSave; return !this.failure && this.saveState !== "error"; }

  // Destructive and structural changes (Stage 9): persist first, then apply. `perform` runs the usual model methods;
  // their saves are collected instead of written, the model goes straight back to its current state, and the proposed
  // state is written. Only when storage accepts it does the model (and so the UI) change. If the write fails nothing
  // was ever applied, so there is nothing to roll back. The same path is used with every storage adapter.
  // Resolves { ok, result, code?, skipped? }; `result` is perform's return value; perform returning false skips.
  async applyAfterSave(perform) {
    const capture = () => ({ text: JSON.stringify(this.toStorageState()), history: this.history.slice() });
    const restore = (snapshot) => { this.adoptState(snapshot.text); this.history = snapshot.history.slice(); };
    const before = capture(), changes = [], clearsBefore = this.undoClears || 0, loadsBefore = this.loadSeq || 0;
    let result;
    this.collecting = changes;
    try { result = perform(); }
    catch (error) { this.collecting = null; restore(before); throw error; }
    this.collecting = null;
    if (result === false || !changes.length) { if (changes.length) restore(before); return { ok: result !== false, result, skipped: true }; }
    const proposed = capture();
    restore(before);

    const change = { ...changes[changes.length - 1], ops: changes.map((c) => c.op) };
    const shared = BoardModel.changesData(change); if (shared) this.pendingData = (this.pendingData || 0) + 1;
    this.pendingSaves += 1; this.saveState = "saving"; this.countDataSave(change);
    window.dispatchEvent(new CustomEvent("jarc-save", {detail:"saving"}));
    const done = this.storage.commit(change, JSON.parse(proposed.text));
    this.lastSave = done.then((outcome) => outcome.ok);
    const outcome = await done;
    this.pendingSaves -= 1; if (shared) this.pendingData -= 1;
    if (outcome.ok) {
      // Another change made while this one was saving was built on the old state; re-apply on top so it isn't lost
      // and the next save stores both. Otherwise adopt exactly what was saved. Server IDs and loaded records that arrived meanwhile
      // are not such a change: they are added to what was saved (performing an import again would create its records twice).
      if (capture().text !== this.withLoadsSince(loadsBefore, before).text) { this.supersedeFailure(proposed.text, changes); result = perform(); }
      else {
        const saved = this.withLoadsSince(loadsBefore, proposed);
        restore(saved); this.persisted = saved;
        // Undo was cleared while this saved (someone else's change came in): the history taken before it isn't brought back.
        if ((this.undoClears || 0) !== clearsBefore) { this.history = []; this.future = []; this.persisted = { ...saved, history: [] }; }
        this.supersedeFailure(proposed.text, changes);
      }
    }
    if (!this.pendingSaves) this.loadLog = [];
    // Changes made while this one was being sent were queued behind it and never sent. They go back and wait for Retry, before the
    // server's latest copy is applied: that would replace them on screen, and Retry would report "saved" with nothing left to send.
    if (!outcome.ok && outcome.code !== StorageError.CODES.CANCELLED && this.pendingData > 0 && this.lastDataChange) this.rollback(this.withLatestIds(this.lastDataChange), { ok: false, code: StorageError.CODES.CANCELLED });
    const held = this.failure, saved = this.persisted.text;
    this.applyReconcile(outcome.reconcile);
    if (held) this.releaseReplacedCells(held, saved); // a conflict brought the server's latest copy: the same as a live update for the failure that waits
    if (!this.pendingSaves) { // an earlier failed change may still wait for Retry: then the status says so again
      this.saveState = this.failure ? "error" : "saved"; this.saveError = this.failure ? this.failure.code : "";
      window.dispatchEvent(new CustomEvent("jarc-save", {detail:this.saveState}));
    }
    if (outcome.ok) return { ok: true, result };
    // CANCELLED: an earlier optimistic save failed first; report that failure's reason.
    return { ok: false, result, code: outcome.code === StorageError.CODES.CANCELLED ? (this.saveError || outcome.code) : outcome.code, ...(outcome.details ? { details: outcome.details } : {}) };
  }

  normalizeBoards() {
    this.workspaces.forEach((space) => space.boards.forEach((board) => {
      board.records ||= []; board.activity ||= [];
      board.groups ||= ["New", "Working", "Done"];
      board.savedViews ||= [];
      board.groupMeta = board.groupMeta && typeof board.groupMeta === "object" ? board.groupMeta : {};
      board.favorite ||= false;
      board.description ||= "";
      board.columns ||= this.defaultColumns.map((column) => ({ ...column, visible: board.columnConfig?.[column.key]?.visible !== false, connection: board.columnConfig?.[column.key]?.connection || "", required: column.key === "serial", defaultValue: "", options: [] }));
      board.columns.forEach((column) => { column.visible ??= true; column.connection ||= ""; column.defaultValue ||= ""; column.options ||= []; });
      if(!board.nextItemNumber){ const numbers=board.records.map((row)=>String(row.serial||"").match(/^New item(?: (\d+))?$/i)).filter(Boolean).map((match)=>Number(match[1]||1)); board.nextItemNumber=(numbers.length?Math.max(...numbers):0)+1; }
    }));
  }
  get workspace() { return this.workspaces.find((space) => space.id === this.currentWorkspaceId) || this.workspaces[0]; }
  get board() { return this.workspace?.boards.find((board) => board.id === this.currentBoardId) || this.workspace?.boards[0]; }
  get rows() { return this.board?.records || []; }
  get allRecords() { return this.workspaces.flatMap((space) => space.boards.flatMap((board) => { const byType=(type)=>board.columns?.find((column)=>column.type===type)?.key; return board.records.map((record) => ({ ...record, owner:record[byType("owner")]??record.owner, status:record[byType("status")]??record.status, priority:record[byType("priority")]??record.priority, dueDate:record[this.dueColumn(board)?.key]??record.dueDate, boardId: board.id, boardName: board.name, workspaceId: space.id, workspaceName:space.name, boardArchived:Boolean(board.archived), workspaceArchived:Boolean(space.archived) })); })); }
  get myWork() { return this.allRecords.filter((record) => !record.archived && !record.boardArchived && !record.workspaceArchived && this.isMine(record.owner)); }
  get visibleColumns() { return this.orderedColumns.filter((column) => this.columnShown(column)); }
  get statusColumn() { return this.board.columns.find((column)=>column.type==="status"); }
  get groupColumn() { return this.board.columns.find((column)=>column.type==="group"); }
  get ownerColumn() { return this.board.columns.find((column)=>column.type==="owner"); }
  get priorityColumn() { return this.board.columns.find((column)=>column.type==="priority"); }
  get sortColumn() { return this.board.columns.find((column)=>column.type==="date"); }
  // ---- Record ID: each record's permanent ID (the server's record ID), shown as a read-only system column on shared server
  // boards. It is the same for everyone, never changes, and is what the API's /records/{id} takes. Not a board column: it is
  // never stored in records or the board's columns, and the key can't be used by a real column (the server refuses it).
  static RECORD_ID = "__record_id";
  static isRecordId(text) { return /^[0-9a-f]{24}$/i.test(String(text ?? "")); }
  get serverBacked() { return this.storage?.adapter?.mode === "resource"; }
  get recordIdShown() { return this.serverBacked && !this.settings?.hideRecordId; }
  get systemColumnCount() { return this.recordIdShown ? 1 : 0; }
  // The record's permanent ID, or null while a new record is still being saved (it has only a temporary local ID until then).
  recordIdOf(row) { const id = this.serverId(row?.id); return BoardModel.isRecordId(id) ? id.toLowerCase() : null; }
  cellOf(row, key) { return key === BoardModel.RECORD_ID ? (this.recordIdOf(row) || "") : row[key]; }
  get archivedCount() { return this.rows.filter((row)=>row.archived).length; }
  get canUndo() { return this.history.length > 0; }
  get canRedo() { return Boolean(this.future?.length); }
  get unreadCount() { return this.feed ? this.feed.filter((item) => this.feedUnread(item)).length : this.notifications.filter((item) => !item.read).length; }
  get favoriteBoards() { return this.workspaces.flatMap((space) => space.boards.filter((board) => board.favorite && !board.archived && !space.archived).map((board) => ({ ...board, workspaceId: space.id, workspaceName: space.name }))); }
  get recentBoardItems() { return this.recentBoards.map((recent) => { const space = this.workspaces.find((item) => item.id === recent.workspaceId); const board = space?.boards.find((item) => item.id === recent.boardId); return board && !board.archived && !space.archived ? { ...board, workspaceId: space.id, workspaceName: space.name, openedAt: recent.openedAt } : null; }).filter(Boolean).slice(0,5); }

  get visibleRows() {
    if (this.viewAccess()) return []; // S0-B: a refused (or not yet checked) condition shows no records under the view's name
    const query = this.query.trim().toLowerCase();
    const place = new Map(this.rows.map((row, i) => [row, i])), server = this.serverView, serverOrder = server ? server.order : null, orderBy = this.liveOrderBy;
    return this.rowsBeforeText()
      .filter((row) => !query || this.board.columns.some((column) => this.valueText(column, row[column.key]).toLowerCase().includes(query)) || (BoardModel.isRecordId(query) && this.recordIdOf(row) === query))
      .sort(this.rowComparator(place, server, serverOrder, orderBy));
  }
  // What the board DRAWS: the view's rows (visibleRows) plus a record revealed from search that they leave out. Drawing only
  // (AppView.boardRecordsView, the long-board window): select all, exports, counts, range selection and reordering
  // keep to visibleRows, so the revealed record is never acted on as part of the view (the drawer's next / previous walks
  // displayRows: navigation only).
  get displayRows() {
    const rows = this.visibleRows, revealed = this.revealedRow;
    if (!revealed || rows.includes(revealed) || this.viewAccess()) return rows;
    const place = new Map(this.rows.map((row, i) => [row, i])), server = this.serverView;
    return [...rows, revealed].sort(this.rowComparator(place, server, server ? server.order : null, this.liveOrderBy));
  }
  // ---- A record located from search (AppController.openSearchResult): drawn in its group despite the view's filters, search
  // text, quick filters or the archived toggle, and despite not being among a large board's loaded pages, until the person goes
  // Back to view, opens another board or view, or changes any filter (revealKey; AppController.update calls syncReveal before
  // drawing). Nothing saved changes: views and filters stay. excluded: the server said the view leaves it out (a large board).
  revealKey(){return JSON.stringify([this.board?.id??null,this.activeSavedViewId??null,this.currentView,this.viewFilter??null,this.status,this.personFilter,this.quickFilter,this.columnFilter??null,this.query,Boolean(this.showArchived),this.groupBy||""]);}
  reveal(id,{excluded=false}={}){this.revealRecordId=id===null||id===undefined?null:String(id);this.revealSig=this.revealRecordId?this.revealKey():null;this.revealExcluded=Boolean(this.revealRecordId&&excluded);}
  clearReveal(){this.revealRecordId=null;this.revealSig=null;this.revealExcluded=false;}
  // Ends a reveal whose view or filters have changed since. → whether it ended.
  syncReveal(){if(this.revealRecordId&&this.revealSig!==this.revealKey()){this.clearReveal();return true;}return false;}
  // Read only: the revealed row, or null (none, or its view or filters changed since: syncReveal ends it).
  get revealedRow(){const id=this.revealRecordId;if(!id||!this.board||this.revealSig!==this.revealKey())return null;return this.rows.find((r)=>String(r.id)===id)||null;}
  // The revealed record is one this view leaves out: by the server's answer on a large board (excluded), or by its filters, search
  // text, quick filter or archived toggle here. The notice says so.
  get revealHidden(){const row=this.revealedRow;return Boolean(row)&&(this.revealExcluded||!this.matchesShownFilters(row));}
  matchesShownFilters(row){const q=this.query.trim().toLowerCase();return this.viewFilterMatcher()(row)&&(this.showArchived?Boolean(row.archived):!row.archived)&&(this.status==="All"||!this.statusColumn||row[this.statusColumn.key]===this.status)&&this.matchesQuickFilter(row)&&(!this.personFilter||!this.ownerColumn||this.valueList(row[this.ownerColumn.key]).includes(this.personFilter))&&this.matchesColumnFilter(row)&&(!q||this.board.columns.some((c)=>this.valueText(c,row[c.key]).toLowerCase().includes(q))||(BoardModel.isRecordId(q)&&this.recordIdOf(row)===q));}
  // The loaded rows the view shows before its search text is applied: what the text is checked against.
  rowsBeforeText() {
    const server = this.serverView, viewMatch = this.viewFilterMatcher();
    return [...this.rows]
      .filter((row) => !server || server.order.has(String(row.id)) || !server.known.has(String(row.id)))
      .filter(viewMatch)
      .filter((row) => this.showArchived ? row.archived : !row.archived)
      .filter((row) => this.status === "All" || !this.statusColumn || row[this.statusColumn.key] === this.status)
      .filter((row) => this.matchesQuickFilter(row))
      .filter((row) => !this.personFilter || !this.ownerColumn || this.valueList(row[this.ownerColumn.key]).includes(this.personFilter))
      .filter((row) => this.matchesColumnFilter(row));
  }
  // The order of visibleRows. Same order as comparing with localeCompare(…, { numeric: true }), but with one shared collator
  // (localeCompare builds a new one on every call) and each row's sort text worked out once, not on every comparison:
  // sorting is redone on every redraw and every scroll step of a long board.
  static COLLATOR = new Intl.Collator(undefined, { numeric: true });
  rowComparator(place, server, serverOrder, orderBy) {
    const compare = BoardModel.COLLATOR.compare, memo = new Map();
    const textOf = (column, row, key) => { let byRow = memo.get(key); if (!byRow) memo.set(key, (byRow = new Map())); let text = byRow.get(row); if (text === undefined) { text = this.sortText(column, this.cellOf(row, key)); byRow.set(row, text); } return text; };
    const order = orderBy ? orderBy.map((s) => ({ ...s, column: this.board.columns.find((c) => c.key === s.key) })) : null;
    const sorted = this.sortKey || this.sortColumn?.key, key = sorted && !this.isConvertingColumn(sorted) ? sorted : "", column = key ? this.board.columns.find((c) => c.key === key) : null, desc = this.sortDirection === "desc", manual = this.manualSort;
    return (a, b) => {
      if (!server && Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      if (serverOrder) { const x = serverOrder.get(String(a.id)) ?? -1, y = serverOrder.get(String(b.id)) ?? -1; if (x !== y) return x - y; }
      if (order) for (const s of order) { const c = compare(textOf(s.column, a, s.key), textOf(s.column, b, s.key)); if (c) return s.dir === "desc" ? -c : c; }
      if (manual || !key) return place.get(a) - place.get(b);
      const x = textOf(column, a, key), y = textOf(column, b, key);
      return desc ? compare(y, x) : compare(x, y);
    };
  }

  // A direct board link (/boards/{id}) that didn't open: "invalid" | "missing", shown instead of the screen until the next navigation.
  openScreen(screen) { this.boardLinkProblem = null; this.screen = screen; this.selected.clear(); this.save({op:"updateUserState"}); }
  // The board with this server ID (24 hex characters) in any workspace this person can see, or null.
  // A board link's token: the public board number ("100001", canonical decimal) or, for older links, the 24-character server ID.
  // Only boards the server listed for this person are searched, so a number never reveals anything about other boards.
  findBoardByLink(token) {
    const text = String(token ?? "");
    if (/^[1-9][0-9]{0,11}$/.test(text)) { for (const workspace of this.workspaces) for (const board of workspace.boards) if (board.publicId !== undefined && board.publicId !== null && String(board.publicId) === text) return { board, workspace }; return null; }
    return this.findBoardByServerId(text);
  }
  findBoardByServerId(id) {
    const wanted = String(id ?? "").toLowerCase();
    if (!BoardModel.isRecordId(wanted)) return null;
    for (const workspace of this.workspaces) for (const board of workspace.boards) if (this.serverId(board.id).toLowerCase() === wanted) return { board, workspace };
    return null;
  }
  openBoard(boardId, workspaceId = this.currentWorkspaceId) {
    boardId = this.idOf(boardId); workspaceId = this.idOf(workspaceId);
    const space = this.workspaces.find(w=>w.id===workspaceId);
    const board = space?.boards.find(b=>b.id===boardId);
    if (!board) throw Error("This board is no longer available.");
    // Timing (window.jarcPerf, AppController.notePerf): from here until the board's records are drawn, and where they came from.
    const before = this.boardLoadState(boardId)?.state || "full";
    this.openTiming = { boardId, at: globalThis.performance?.now?.() ?? Date.now(), from: before === "full" || before === "partial" ? "memory" : before === "cached" ? "copy" : "load" };
    this.invalidateRelated(); // linked names and mirror values are asked for again on opening a board
    this.boardLinkProblem = null; this.currentWorkspaceId=workspaceId; this.currentBoardId=boardId; this.screen="board";
    this.currentView="table"; this.resetMainView(); this.selected.clear(); // Main Table is always the board's first view
    board.openCount=(board.openCount||0)+1;
    this.recentBoards=[{boardId,workspaceId,openedAt:new Date().toISOString()},...this.recentBoards.filter(r=>r.boardId!==boardId||r.workspaceId!==workspaceId)].slice(0,10);
    this.save({op:"updateUserState",boardId,workspaceId});
    this.storage?.adapter?.touchBoard?.(this.serverId(boardId));
    this.ensureBoardRecords(boardId);
  }
  // Memory bounds are checked once a board's records have arrived (ensureBoardRecords), and only once every save has
  // finished: a save still queued carries the state from when it was made, records and all.
  scheduleEviction(tries = 5) {
    if (!this.storage?.adapter?.evictionCandidates) return;
    this.lastSave.then(() => { if ((this.pendingSaves > 0 || this.collecting) && tries > 0) this.scheduleEviction(tries - 1); else this.evictLoadedBoards(); }, () => {});
  }
  // Memory bounds (resource mode): past ResourceApiAdapter's limits, the least recently opened boards' records are let go of
  // here and in the adapter; they load again (from this browser's saved copy or the server) when opened. Every copy of the
  // state forgets them together — the live state, the last saved state and the undo history — so nothing can ever read
  // their absence as a deletion, and no undo can bring them back as new records. Never while a save is running or failed.
  evictLoadedBoards() {
    const adapter = this.storage?.adapter;
    if (!adapter?.evictionCandidates || this.pendingSaves > 0 || this.failure || this.collecting) return [];
    const ids = adapter.evictionCandidates(this.serverId(this.currentBoardId));
    if (!ids.length) return [];
    const drop = new Set(ids.map(String)), modelIds = new Set();
    const clear = (workspaces) => { for (const w of workspaces) for (const b of w.boards || []) if (drop.has(this.serverId(b.id))) { b.records = []; modelIds.add(b.id); } };
    const fix = (text) => { const state = JSON.parse(text); clear(state.data.workspaces); return JSON.stringify(state); };
    const live = this.toStorageState(), manualSort = this.manualSort; clear(live.data.workspaces); this.adoptState(JSON.stringify(live)); this.manualSort = manualSort;
    this.persisted = { ...this.persisted, text: fix(this.persisted.text), history: [] };
    this.history = []; this.future = []; this.linkedCells = [];
    for (const id of ids) adapter.forgetRecords(id);
    for (const id of modelIds) { delete this.boardLoading[id]; this.selected.clear(); }
    this.evicted = (this.evicted || 0) + ids.length;
    return ids;
  }

  switchWorkspace(id) { const space = this.workspaces.find((item) => item.id === id); if (!space) return; this.boardLinkProblem = null; this.currentWorkspaceId = id; this.currentBoardId = space.boards[0]?.id || ""; this.screen = "home"; this.save({op:"updateUserState",workspaceId:id}); }
  createWorkspace({name,color="#0f9489",icon="W",description=""}) {
    const clean=String(name||"").trim(); if(!clean)return null;
    const workspace={id:"workspace-"+crypto.randomUUID(),name:clean,color,icon:String(icon||clean[0]).slice(0,2),description,boards:[],createdAt:new Date().toISOString()};
    this.snapshot("Workspace creation undone"); this.workspaces.push(workspace); this.currentWorkspaceId=workspace.id; this.currentBoardId=""; this.screen="home"; this.save({op:"createWorkspace",workspaceId:workspace.id}); return workspace;
  }

  setView(view) { if(["table","list","kanban","calendar"].includes(view)){ this.currentView=view; if(this.board)this.board.lastView=view; this.save({op:"updateUserState",boardId:this.board?.id}); } }
  updateWorkspace(id, values) { const space=this.workspaces.find((item)=>item.id===id); if(!space)return false; this.snapshot("Workspace update undone"); if(values.name?.trim())space.name=values.name.trim(); if(values.icon!=null)space.icon=String(values.icon||"").trim().slice(0,40); if(values.color)space.color=values.color; if(values.description!=null)space.description=String(values.description); this.save({op:"updateWorkspace",workspaceId:id}); return true; }
  moveWorkspace(id, direction) { const index=this.workspaces.findIndex((item)=>item.id===id), target=index+(direction==="up"?-1:1); if(index<0||target<0||target>=this.workspaces.length)return false; this.snapshot("Workspace reorder undone"); [this.workspaces[index],this.workspaces[target]]=[this.workspaces[target],this.workspaces[index]]; this.save({op:"updateWorkspace",workspaceId:id,fields:["order"]}); return true; }
  deleteWorkspace(id) { if(!this.workspaces.find(w=>w.id===id)?.archived && this.workspaces.filter(w=>!w.archived).length<=1)throw new Error("Keep at least one active workspace."); if(this.workspaces.length<=1)throw new Error("Keep at least one workspace."); const index=this.workspaces.findIndex((item)=>item.id===id); if(index<0)return; this.snapshot("Workspace deletion undone"); this.workspaces.splice(index,1); if(this.currentWorkspaceId===id){ const next=this.workspaces.find(w=>!w.archived)||this.workspaces[0];this.currentWorkspaceId=next.id; this.currentBoardId=next.boards[0]?.id||""; this.screen="home"; } this.save({op:"deleteWorkspace",workspaceId:id}); }
  moveBoardToWorkspace(boardId,targetWorkspaceId) { const source=this.workspace; const idx=source.boards.findIndex((b)=>b.id===boardId); const target=this.workspaces.find((w)=>w.id===targetWorkspaceId); if(idx<0||!target||target.id===source.id)return false; this.snapshot("Board move undone"); const [board]=source.boards.splice(idx,1); target.boards.push(board); if(this.currentBoardId===boardId){this.currentWorkspaceId=target.id;} this.save({op:"updateBoard",boardId,workspaceId:target.id,fromWorkspaceId:source.id}); return true; }
  archiveBoard(boardId, archived=true) { const board=this.workspace.boards.find((b)=>b.id===boardId); if(!board)return; this.snapshot("Board archive undone"); board.archived=archived; this.save({op:"updateBoard",boardId}); }
  addMember({email,role="Editor"}) { const clean=String(email||"").trim(); if(!clean)return false; if(this.members.some((m)=>m.email.toLowerCase()===clean.toLowerCase()))return false; this.members.push({id:`member-${Date.now()}`,name:clean.split("@")[0],email:clean,role,status:"Local contact"}); this.save({op:"updateMembers"}); return true; }
  removeMember(id) { this.members=this.members.filter((m)=>m.id!==id); this.save({op:"updateMembers"}); }

  // Several changes as ONE Undo step (a column settings save: details, then the default value): only the first snapshot
  // taken inside fn is recorded, under `label`, and it restores the state before all of them. The saves are unchanged.
  groupHistory(label, fn) { if (this.historyGroup) return fn(); this.historyGroup = { label, taken: false }; try { return fn(); } finally { this.historyGroup = null; } }
  snapshot(label) { this.future = []; const group = this.historyGroup; if (group) { if (group.taken) return; group.taken = true; label = group.label || label; } this.history.push({ label, workspaces: JSON.stringify(this.workspaces), currentWorkspaceId: this.currentWorkspaceId, currentBoardId: this.currentBoardId, manualSort:this.manualSort, sortKey:this.sortKey, sortDirection:this.sortDirection }); this.history = this.history.slice(-30); }
  captureState(label) { return { label, workspaces: JSON.stringify(this.workspaces), currentWorkspaceId: this.currentWorkspaceId, currentBoardId: this.currentBoardId, manualSort:this.manualSort, sortKey:this.sortKey, sortDirection:this.sortDirection }; }
  // Undo and redo replace the rows with an earlier state, which may hold a row WITHOUT a cell it has now: a record older than
  // the column, or an imported one. A missing cell is never sent, so the value filled in since would stay on the server while the
  // screen shows none. Such a cell goes back to "empty" instead, which is sent like any cleared cell.
  // Connect cells: only links this person added to an empty cell (noteLinked, remembered while there is undo history), and only while
  // the row on screen still has the cell (it goes when this person loses access to the linked board). Any other missing Connect cell
  // is left alone: it may have links this person can't see. Required cells can't be emptied (the server refuses it): the value stays,
  // on screen too, and undo says so (keptRequired).
  // Record IDs are followed to the current one (a new or re-created record gets its ID from the server).
  noteLinked(row, column, value) { if (column.type === "connect" && !this.valueList(row?.[column.key]).length && this.valueList(value).length) (this.linkedCells ||= []).push([row.id, column.key]); }
  latestId(id) { let text = String(id); for (let n = 0; n < 50 && this.idAliases.has(text); n += 1) text = String(this.idAliases.get(text)); return text; }
  withLatestIds(change) {
    const id = (value) => (this.idAliases.has(String(value)) ? this.latestId(value) : value), out = { ...change };
    for (const k of ["recordId", "boardId"]) if (out[k] !== undefined && out[k] !== null) out[k] = id(out[k]);
    if (Array.isArray(out.recordIds)) out.recordIds = out.recordIds.map(id);
    return out;
  }
  static UNSENT_TYPES = new Set(["mirror", "formula", "files", "group"]); // worked out by the server, or kept apart from the cells
  // replace() puts the earlier state in place; then the cells it misses are emptied. Only rows both states have are looked at.
  replaceRows(replace) {
    const before = new Map(this.workspaces.flatMap((w) => w.boards).map((b) => [this.latestId(b.id), b]));
    const linked = new Set((this.linkedCells || []).map(([id, key]) => `${this.latestId(id)}|${key}`));
    replace();
    this.keptRequired = [];
    for (const board of this.workspaces.flatMap((w) => w.boards)) {
      const was = before.get(this.latestId(board.id)); if (!was) continue;
      const columns = board.columns.filter((c) => !BoardModel.UNSENT_TYPES.has(c.type)), rows = columns.length ? board.records.filter((row) => columns.some((c) => row[c.key] === undefined)) : [];
      if (!rows.length) continue;
      const shown = new Map(was.records.map((row) => [this.latestId(row.id), row]));
      for (const row of rows) {
        const id = this.latestId(row.id), now = shown.get(id); if (!now) continue;
        for (const c of columns) {
          if (row[c.key] !== undefined || now[c.key] === undefined || (c.type === "connect" && !linked.has(`${id}|${c.key}`))) continue;
          if (c.required) { row[c.key] = now[c.key]; if (this.hasValue(now[c.key])) this.keptRequired.push(c.label || c.key); }
          else row[c.key] = c.type === "checkbox" ? false : this.isMultiColumn(c) ? [] : "";
        }
      }
    }
  }
  restoreEntry(entry, reason = "undo") { this.replaceRows(() => { this.workspaces = JSON.parse(entry.workspaces); this.currentWorkspaceId = entry.currentWorkspaceId; this.currentBoardId = entry.currentBoardId; this.normalizeBoards(); }); this.manualSort=entry.manualSort??Boolean(this.board?.manualOrder); this.sortKey=entry.sortKey??this.sortKey;this.sortDirection=entry.sortDirection??this.sortDirection; this.save({op:"replaceAll",reason}); }
  // Undo / redo restore whole snapshots and save them like any change (version-checked: a colleague's newer change is
  // a conflict, never overwritten). A colleague's change arriving, a failed save or a new change clears redo.
  undo() { const entry = this.history.pop(); if (!entry) return "Nothing to undo"; (this.future ||= []).push(this.captureState(entry.label)); this.future = this.future.slice(-30); this.restoreEntry(entry); return this.keptRequired.length ? `${entry.label}. ${[...new Set(this.keptRequired)].join(", ")} can't be empty, so its value stays.` : entry.label; }
  redo() { const entry = this.future?.pop(); if (!entry) return "Nothing to redo"; this.history.push(this.captureState(entry.label)); this.restoreEntry(entry, "redo"); return entry.label.replace(/ undone$/, " redone"); }

  createBoard(name="Untitled board", description="", template="blank") {
    this.snapshot("Board creation undone");
    const keys=template==="blank"?["serial"]:template==="inventory"?["serial","group","owner","received","invoice","dueDate","status","notes"]:["serial","group","owner","dueDate","status","priority","notes"];
    const board={id:"board-"+crypto.randomUUID(),name:name.trim()||"Untitled board",description,icon:"D",records:[],activity:[],createdAt:new Date().toISOString(),groups:["New","Working","Done"],savedViews:[],columns:this.defaultColumns.filter(c=>keys.includes(c.key)).map(c=>({...c,visible:true,required:c.key==="serial",defaultValue:"",options:[]}))};
    // A blank board starts with only its primary column, labelled "Item". The key stays "serial" for compatibility.
    if(template==="blank")board.columns[0].label="Item";
    this.workspace.boards.push(board); this.openBoard(board.id); this.log("Board created"); this.save({op:"createBoard",boardId:board.id,workspaceId:this.workspace.id}); return board;
  }

  // Board icon (shared): "icon:<name>", one emoji, or "" for the default. The server validates the value.
  setBoardIcon(id, value) { const board = this.workspaces.flatMap((w) => w.boards).find((b) => String(b.id) === String(this.idOf(id))); if (!board || board.source?.readOnly) return false; const v = String(value || "").trim().slice(0, 40); if ((board.icon || "") === v) return true; this.snapshot("Icon change undone"); board.icon = v; this.save({ op: "updateBoard", boardId: board.id }); return true; }
  renameBoard(id, name) { const board = this.workspace.boards.find((item) => item.id === id); if (board && name.trim()) { this.snapshot("Board rename undone"); board.name = name.trim(); this.log("Board renamed"); this.save({op:"updateBoard",boardId:id}); } }
  // The copy's rows and views are new records and views: each gets a new temporary ID of its own, as any new record does. Under their
  // source's IDs, the server IDs the copy received replaced the source's own everywhere in this tab (one ID stands for one record or
  // view), so until the page was loaded again no change on either board could be sent (ResourceApiAdapter.unsendable refused it).
  duplicateBoard(id) {
    const source = this.workspace.boards.find((item) => item.id === id); if (!source) return; this.snapshot("Board duplication undone"); const copy = JSON.parse(JSON.stringify(source)); delete copy.source; copy.id = `board-${Date.now()}`; delete copy.publicId; copy.name = `${source.name} copy`; copy.activity = [{ id: Date.now(), text: `Duplicated from ${source.name}`, at: new Date().toISOString() }];
    const taken = new Set(); for (const w of this.workspaces) for (const b of w.boards || []) for (const x of [...(b.records || []), ...(b.savedViews || [])]) taken.add(String(x.id));
    let next = Date.now() * 1000 + Math.floor(Math.random() * 1000); const fresh = () => { while (taken.has(String(next))) next += 1; taken.add(String(next)); return next; };
    for (const row of copy.records || []) row.id = fresh();
    for (const view of copy.savedViews || []) view.id = fresh();
    this.workspace.boards.push(copy); this.openBoard(copy.id); this.save({op:"createBoard",boardId:copy.id,workspaceId:this.workspace.id});
  }
  deleteBoard(id) {
    this.snapshot("Board deletion undone"); this.workspace.boards=this.workspace.boards.filter(b=>b.id!==id);
    if(this.currentBoardId===id){this.currentBoardId=this.workspace.boards.find(b=>!b.archived)?.id||"";this.screen="home";} this.save({op:"deleteBoard",boardId:id,workspaceId:this.workspace.id});
  }

  upsert(record) {
    this.snapshot(record.id ? "Record edit undone" : "Record creation undone");
    const id = record.id ? this.idOf(record.id) : this.nextRecordId();
    const prior=this.rows.find(r=>r.id===id);
    const at=new Date().toISOString();
    if(!prior&&!(this.groupField in record)&&this.activeGroups.length)record={...record,[this.groupField]:this.activeGroups[0]}; // new records without a group join the first one
    const clean = { ...prior, ...record, id, createdAt:prior?.createdAt || at, updatedAt:at, activity:[...(prior?.activity||[]),{at,text:prior?"Record updated":"Record created",by:this.profile.name}].slice(-50) };
    // A column the server is converting (G4) gets no default here: the server fills its default when the conversion ends.
    this.board.columns.forEach((column)=>{ if(clean[column.key] === undefined && this.isConvertingColumn(column.key)) return; if(clean[column.key] === undefined) clean[column.key]=column.type==="checkbox"?false:this.isMultiColumn(column)?this.valueList(column.defaultValue):column.defaultValue; else if(this.isMultiColumn(column)) clean[column.key]=this.valueList(clean[column.key]); });
    if (prior) this.board.columns.forEach((column) => this.noteLinked(prior, column, clean[column.key]));
    const index = this.rows.findIndex((row) => row.id === id);
    if (index >= 0) this.rows[index] = clean; else this.rows.unshift(clean);
    this.log(index >= 0 ? `Updated ${clean.serial}` : `Added ${clean.serial}`); this.save({op:index>=0?"updateRecord":"createRecord",boardId:this.board.id,recordId:id}); return clean;
  }
  updateCell(id, field, value) { const column = this.board.columns.find((item) => item.key === field); const row = this.rows.find((item) => item.id === this.idOf(id)); if (!column || !row) return; if (column.required && !this.hasValue(value)) return; this.snapshot(`${column.label} change undone`); this.noteLinked(row, column, value); row[field] = column.type === "checkbox" ? Boolean(value) : this.isMultiColumn(column) ? this.valueList(value) : String(value); this.recordActivity(row, `Changed ${column.label}`); this.log(`Updated ${column.label} on ${row.serial}`); this.save({op:"updateRecord",boardId:this.board.id,recordId:row.id,fields:[field]}); }
  moveRecord(id, updates) { const row = this.rows.find((item) => item.id === this.idOf(id)); if (!row) return; this.snapshot("Record move undone"); Object.assign(row, updates); this.log(`Moved ${row.serial} to ${updates.status || updates.group}`); this.save({op:"updateRecord",boardId:this.board.id,recordId:row.id,fields:Object.keys(updates)}); }
  remove(ids) { this.snapshot("Record deletion undone"); const removeIds = new Set(ids.map((id)=>this.idOf(id))); const names = this.rows.filter((row) => removeIds.has(row.id)).map((row) => row.serial); this.board.records = this.rows.filter((row) => !removeIds.has(row.id)); removeIds.forEach((id) => this.selected.delete(id)); this.log(`Deleted ${names.join(", ")}`); this.save({op:"deleteRecords",boardId:this.board.id,recordIds:[...removeIds]}); }
  duplicateRecord(id) { const source = this.rows.find((row) => row.id === this.idOf(id)); if (!source) return false; this.snapshot("Item duplication undone"); const copy = { ...source, id: Date.now()*1000+Math.floor(Math.random()*1000), serial: `${source.serial} copy`, archived:false }; this.rows.unshift(copy); this.manualSort=true; this.log(`Duplicated ${source.serial}`); this.save({op:"createRecord",boardId:this.board.id,recordId:copy.id}); return copy.id; }
  quickAdd(group=null) { this.snapshot("Quick add undone"); const id = this.nextRecordId(); const row={id,archived:false,pinned:false}; this.board.columns.forEach((column)=>{ if(this.isConvertingColumn(column.key))return; if(column.type==="checkbox")row[column.key]=false; else if(column.type==="group")row[column.key]=column.defaultValue||this.activeGroups[0]; else if(column.type==="status")row[column.key]=column.defaultValue||column.options[0]||"Review"; else if(column.type==="owner")row[column.key]=this.valueList(column.defaultValue); else if(this.isMultiColumn(column))row[column.key]=this.valueList(column.defaultValue); else if(column.type==="priority")row[column.key]=column.defaultValue||"Medium"; else row[column.key]=column.defaultValue; }); const used=new Set(this.rows.map((item)=>String(item.serial||"").toLowerCase())); let number=this.board.nextItemNumber||1,name=number===1?"New item":`New item ${number}`; while(used.has(name.toLowerCase())){number+=1;name=`New item ${number}`;} this.board.nextItemNumber=number+1; row.serial=name; { const g=group&&this.board.groups.includes(group)?group:this.groupOf(row)||this.activeGroups[0]; if(g)row[this.groupField]=g; } this.rows.unshift(row); this.showArchived=false; this.manualSort=true; this.log(`Added ${name}`); this.save({op:"createRecord",boardId:this.board.id,recordId:id}); return id; }
  togglePin(id) { const row=this.rows.find((item)=>item.id===this.idOf(id)); if(!row)return; this.snapshot("Pin change undone"); row.pinned=!row.pinned; this.log(`${row.pinned?"Pinned":"Unpinned"} ${row.serial}`); this.save({op:"updateRecord",boardId:this.board.id,recordId:row.id,fields:["pinned"]}); }
  archiveItem(id, archived=true) { const row=this.rows.find((item)=>item.id===this.idOf(id)); if(!row)return; this.snapshot(archived?"Archive undone":"Restore undone"); row.archived=archived; this.recordActivity(row,archived?"Record archived":"Record restored"); this.selected.delete(row.id); this.log(`${archived?"Archived":"Restored"} ${row.serial}`); this.save({op:"updateRecord",boardId:this.board.id,recordId:row.id,fields:["archived"]}); }
  reorderRecord(id,targetId,position="before") {
    const visible=this.visibleRows, source=visible.find(r=>r.id===this.idOf(id)), target=visible.find(r=>r.id===this.idOf(targetId));
    if(!source||!target||source===target||!["before","after"].includes(position))return false;
    if(Boolean(source.pinned)!==Boolean(target.pinned))return false;
    // Grouped by a column (presentation): rows stay in their own section. Board groups: dropping on a row of another
    // group moves the record into that group.
    const viewGroup=this.groupByColumn;
    if(viewGroup&&this.groupValue(source,viewGroup)!==this.groupValue(target,viewGroup))return false;
    const regroup=!viewGroup&&this.groupOf(source)!==this.groupOf(target)&&this.board.groups.includes(this.groupOf(target))?this.groupOf(target):null;
    const reordered=visible.filter(r=>r!==source);reordered.splice(reordered.indexOf(target)+(position==="after"?1:0),0,source);
    if(!regroup&&reordered.every((r,i)=>r===visible[i]))return false;
    this.snapshot(regroup?"Move to group undone":"Row order restored");
    if(regroup){source[this.groupField]=regroup;this.recordActivity(source,`Moved to group ${regroup}`);}
    // Replace only visible slots. Hidden and archived records retain their positions.
    const ids=new Set(visible.map(r=>r.id));let index=0;
    this.board.records=this.rows.map(r=>ids.has(r.id)?reordered[index++]:r);
    this.manualSort=true;this.board.manualOrder=true;
    this.save({op:"reorderRecords",boardId:this.board.id});return true;
  }

  // ---- Permanent board groups. A record's group is its group column's value when the board has one, otherwise
  // row["@group"] (filled from the record's groupId; "@" can't appear in a column key or a stored field name check). groupMeta keeps each group's
  // colour and archived flag by name. Collapsing is a per-person view preference (user state), never board data.
  // Official JARC group colours, in default order (a group without its own colour takes the one for its position).
  static GROUP_COLORS = Object.freeze([{name:"JARC Teal",value:"#00a5a8"},{name:"Green",value:"#08ab4b"},{name:"Purple",value:"#7c5cbf"},{name:"Gold",value:"#d39e1a"},{name:"Blue",value:"#3b82f6"},{name:"Red",value:"#e5484d"},{name:"Orange",value:"#f97316"},{name:"Pink",value:"#ec4899"},{name:"Indigo",value:"#6366f1"},{name:"Blue-grey",value:"#64748b"}]);
  // Softer, eye-friendly tones (shown beside the vivid set in the group colour pickers).
  static GROUP_SOFT = Object.freeze([{name:"Soft blue",value:"#7aa2e3"},{name:"Soft green",value:"#6dbb8a"},{name:"Lavender",value:"#a594e0"},{name:"Apricot",value:"#e6a06b"},{name:"Rose",value:"#e08aa8"},{name:"Coral",value:"#e38b80"},{name:"Sage",value:"#7fb3a8"},{name:"Sand",value:"#c9ad6e"}]);
  static JARC_TEAL = "#00a5a8";
  static LEGACY_ACCENT = "#0f9489"; // the built-in accent before Phase 9C (never a personal choice)
  // Settings from older versions (no appearanceVersion): the stored theme stays as it was; the old built-in accent
  // becomes JARC Teal; anything else is kept. Later versions are returned unchanged.
  static migrateAppearance(settings){if(Number(settings.appearanceVersion)>=2)return settings;const out={...settings,appearanceVersion:2};if(String(out.accentColor||"").toLowerCase()===BoardModel.LEGACY_ACCENT)out.accentColor=BoardModel.JARC_TEAL;if(!out.palette)out.palette="default";return out;}
  static isGroupColor(c){return /^#[0-9a-f]{6}$/i.test(String(c||""));}
  get groupField(){return this.groupColumn?.key||"@group";}
  // The records in the order the table shows them: by group (expanded groups only) when the board shows its groups, otherwise
  // as listed. Keyboard range selection uses it, so it never reaches records that aren't on screen.
  screenRows(){
    const rows=this.visibleRows;
    if(!(this.currentView==="table"&&!this.groupByColumn&&!this.showArchived&&this.board?.groups?.length))return rows;
    const out=[], shown=[...this.activeGroups,""];
    for(const g of shown){if(this.isGroupCollapsed(g))continue;for(const r of rows)if(this.groupOf(r)===g)out.push(r);}
    return out;
  }
  groupOf(row){return String(row?.[this.groupField]??"").trim();}
  get activeGroups(){const meta=this.board?.groupMeta||{};return (this.board?.groups||[]).filter((g)=>!meta[g]?.archived);}
  // The columns a new record can't be saved without: required, with no default, and not filled in automatically (the Name is asked
  // for separately; the group comes from the group choice; a checkbox starts unticked; files are added after creation). The server
  // checks the same rule (validation/resources.js), so quick create asks for exactly these and nothing else.
  // A column the server is converting to another type (G4 columnState): read-only until the conversion ends; new records
  // leave it out (the server writes its default when the conversion ends).
  isConvertingColumn(key){return Boolean(this.board?.columnState?.[key]?.converting);}
  // O10: a record created during the conversion of a column WITH a default has no cell yet; the server writes the default when
  // the conversion ends. Its empty cell means "default pending", not blank (columnState.defaultPending + created since the lock).
  isPendingDefault(row,key){const s=this.board?.columnState?.[key];return Boolean(s?.converting&&s.defaultPending&&s.since&&row?.createdAt&&String(row.createdAt)>=String(s.since)&&!this.hasValue(row[key]));}
  get quickCreateColumns(){return (this.board?.columns||[]).filter((c)=>c.key!=="serial"&&c.key!==this.groupField&&c.required&&!["checkbox","files","group"].includes(c.type)&&!this.hasValue(c.defaultValue)&&!this.isConvertingColumn(c.key));}
  get archivedGroupNames(){const meta=this.board?.groupMeta||{};return (this.board?.groups||[]).filter((g)=>meta[g]?.archived);}
  groupColor(name){const own=this.board?.groupMeta?.[name]?.color;if(BoardModel.isGroupColor(own))return own;const i=Math.max(0,(this.board?.groups||[]).indexOf(name));return BoardModel.GROUP_COLORS[i%BoardModel.GROUP_COLORS.length].value;}
  nextGroupColor(){const used=new Set(this.board.groups.map((g)=>this.groupColor(g)));return (BoardModel.GROUP_COLORS.find((c)=>!used.has(c.value))||BoardModel.GROUP_COLORS[this.board.groups.length%BoardModel.GROUP_COLORS.length]).value;}
  setGroupMeta(name,patch){this.board.groupMeta||={};this.board.groupMeta[name]={...(this.board.groupMeta[name]||{}),...patch};}
  uniqueGroupName(base){const stem=String(base||"").trim().slice(0,190)||"New group";let name=stem,i=2;while(this.board.groups.includes(name))name=`${stem} ${i++}`;return name;}
  groupRows(name,rows=this.rows){return rows.filter((r)=>this.groupOf(r)===name);}
  isGroupCollapsed(name){return (this.collapsedGroups[this.board?.id]||[]).includes(name);}
  toggleGroupCollapsed(name,force){const id=this.board.id,set=new Set(this.collapsedGroups[id]||[]);const on=force??!set.has(name);if(on)set.add(name);else set.delete(name);this.collapsedGroups[id]=[...set].filter((g)=>this.board.groups.includes(g));this.save({op:"updateUserState"});return on;}
  // Saved as this person's preference (updateUserState): kept in this browser only, never sent to the server
  // (ResourceApiAdapter.USER_ONLY_OPS), so it never touches a record. Nothing changed → nothing saved.
  // → the number of groups whose state changed.
  collapseAllGroups(collapsed){const id=this.board.id,before=new Set(this.collapsedGroups[id]||[]),next=collapsed?[...this.board.groups]:[];const changed=collapsed?next.filter((g)=>!before.has(g)).length:before.size;if(!changed)return 0;this.collapsedGroups[id]=next;this.save({op:"updateUserState"});return changed;}
  setGroupColor(name,color){if(!this.board.groups.includes(name)||!BoardModel.isGroupColor(color)||this.groupColor(name)===color)return false;this.snapshot("Group colour change undone");this.setGroupMeta(name,{color});this.log(`Changed the colour of group ${name}`);this.save({op:"updateGroups",boardId:this.board.id});return true;}
  // Back to the default colour (the palette colour for its position); stored as "" on the board.
  resetGroupColor(name){if(!this.board.groups.includes(name)||!this.board.groupMeta?.[name]?.color)return false;this.snapshot("Group colour change undone");this.setGroupMeta(name,{color:""});this.log(`Reset the colour of group ${name}`);this.save({op:"updateGroups",boardId:this.board.id});return true;}
  moveGroup(name,delta){const list=this.board.groups,i=list.indexOf(name),j=i+Number(delta);if(i<0||j<0||j>=list.length||i===j)return false;this.snapshot("Group move undone");list.splice(i,1);list.splice(j,0,name);this.log(`Moved group ${name}`);this.save({op:"updateGroups",boardId:this.board.id});return true;}
  // Archived groups disappear from the table (their records keep their group) and can be restored. The last visible
  // group can't be archived.
  archiveGroup(name,archived=true){if(!this.board.groups.includes(name)||Boolean(this.board.groupMeta?.[name]?.archived)===archived)return false;if(archived&&this.activeGroups.length<=1)return false;this.snapshot(archived?"Group archive undone":"Group restore undone");this.setGroupMeta(name,{archived});this.log(`${archived?"Archived":"Restored"} group ${name}`);this.save({op:"updateGroups",boardId:this.board.id});return true;}
  // Duplicate: the group's structure (name, colour, position after the original). withRecords also copies its
  // records' values as new records — never their files, updates (comments) or history.
  duplicateGroup(name,{withRecords=false}={}){
    if(!this.board.groups.includes(name))return null;
    const copyName=this.uniqueGroupName(`${name} copy`);
    this.snapshot("Group duplication undone");
    this.board.groups.splice(this.board.groups.indexOf(name)+1,0,copyName);this.setGroupMeta(copyName,{color:this.groupColor(name),archived:false});
    let copies=[];
    if(withRecords){
      const files=new Set(this.board.columns.filter((c)=>c.type==="files").map((c)=>c.key)), base=Date.now()*1000;
      copies=this.groupRows(name).filter((r)=>!r.archived).map((s,i)=>{const copy=JSON.parse(JSON.stringify(s));for(const k of ["version","createdAt","updatedAt"])delete copy[k];for(const k of files)delete copy[k];return {...copy,id:base+i,[this.groupField]:copyName,archived:false,pinned:false,activity:[]};});
      const last=this.rows.reduce((at,r,i)=>this.groupOf(r)===name?i:at,-1);this.rows.splice(last+1,0,...copies);
    }
    this.log(`Duplicated group ${name}${copies.length?` with ${copies.length} records`:""}`);
    this.save({op:copies.length?"createRecords":"updateGroups",boardId:this.board.id,...(copies.length?{recordIds:copies.map((c)=>c.id)}:{})});
    return copyName;
  }
  // Move records into a group (record menu, bulk "Move to group").
  moveToGroup(ids,name){if(!this.board.groups.includes(name))return 0;const set=new Set(ids.map((id)=>this.idOf(id))),rows=this.rows.filter((r)=>set.has(r.id)&&this.groupOf(r)!==name);if(!rows.length)return 0;this.snapshot(`Move to ${name} undone`);rows.forEach((r)=>{r[this.groupField]=name;this.recordActivity(r,`Moved to group ${name}`);});this.log(`Moved ${rows.length} record${rows.length===1?"":"s"} to ${name}`);this.save({op:"updateRecords",boardId:this.board.id,recordIds:rows.map((r)=>r.id)});return rows.length;}
  // A new record placed directly in a group (group "Add record", the New record menu).
  addRecordToGroup(name){if(name&&!this.board.groups.includes(name))return null;return this.quickAdd(name);}
  // View Group by: the columns a view may group by (presentation only).
  get groupByColumns(){return this.board.columns.filter((c)=>["status","priority","owner","checkbox"].includes(c.type)||(c.type==="dropdown"&&!c.multiple));}
  get groupByColumn(){return this.groupBy?this.groupByColumns.find((c)=>c.key===this.groupBy)||null:null;}
  groupValue(row,column){const v=row[column.key];if(column.type==="checkbox")return v?"Checked":"Unchecked";if(column.type==="owner"){const list=this.valueList(v);return list.length?this.personLabel(list[0]):"Unassigned";}return String(v??"").trim()||"(empty)";}
  commentCount(id){return Number(this.commentCounts[String(id)]||0);}
  addGroup(name, { color = "", at = null } = {}) { const clean = String(name||"").trim().slice(0,200); if (!clean || this.board.groups.includes(clean)) return false; this.snapshot("Group creation undone"); const index=at===null?this.board.groups.length:Math.max(0,Math.min(at,this.board.groups.length)); this.board.groups.splice(index,0,clean); this.setGroupMeta(clean,{color:BoardModel.isGroupColor(color)?color:this.nextGroupColor(),archived:false}); this.log(`Created group ${clean}`); this.save({op:"updateGroups",boardId:this.board.id}); return true; }
  renameGroup(oldName, newName) { const clean = newName.trim(); if (!clean || this.board.groups.includes(clean)) return false; this.snapshot("Group rename undone"); this.board.groups = this.board.groups.map((name) => name === oldName ? clean : name); this.rows.forEach((row) => { if (this.groupOf(row) === oldName) row[this.groupField] = clean; }); if(this.board.groupMeta?.[oldName]){this.board.groupMeta[clean]=this.board.groupMeta[oldName];delete this.board.groupMeta[oldName];} const folded=this.collapsedGroups[this.board.id]; if(folded?.includes(oldName))this.collapsedGroups[this.board.id]=folded.map((n)=>n===oldName?clean:n); this.log(`Renamed group ${oldName} to ${clean}`); this.save({op:"updateGroups",boardId:this.board.id,affectsRecords:true,group:{from:oldName,to:clean}}); return true; }
  // deleteRecords: the group's records are deleted with it (otherwise they move to moveTo).
  deleteGroup(name, moveTo, { deleteRecords = false } = {}) { if (this.board.groups.length <= 1 || !this.board.groups.includes(name)) return false; if(!deleteRecords&&(moveTo===name||!this.board.groups.includes(moveTo)))return false; this.snapshot("Group deletion undone"); if(deleteRecords){const doomed=new Set(this.rows.filter((r)=>this.groupOf(r)===name).map((r)=>r.id));this.board.records=this.rows.filter((r)=>!doomed.has(r.id));doomed.forEach((id)=>this.selected.delete(id));delete this.board.groupMeta?.[name];this.board.groups=this.board.groups.filter((g)=>g!==name);this.log(`Deleted group ${name} and its records`);this.save({op:"deleteRecords",boardId:this.board.id,group:{remove:name,moveTo:null}});return true;} this.rows.forEach((row) => { if (this.groupOf(row) === name) row[this.groupField] = moveTo; }); delete this.board.groupMeta?.[name]; this.board.groups = this.board.groups.filter((group) => group !== name); this.log(`Deleted group ${name}`); this.save({op:"updateGroups",boardId:this.board.id,affectsRecords:true,group:{remove:name,moveTo}}); return true; }
  addColumn({ label, type, required = false, defaultValue = "", options = "", multiple = false, link = null, mirror = null }) { const clean=String(label||"").trim(); if(!clean||!this.columnTypes.some((item)=>item.type===type))return false; this.snapshot("Column creation undone"); const key=`custom_${Date.now()}_${Math.random().toString(36).slice(2,8)}`; let optionList=[...new Set((Array.isArray(options)?options:String(options).split(",")).map((item)=>String(item).trim()).filter(Boolean))]; if(!optionList.length)optionList=this.newColumnOptions(type); if(type==="connect"&&!link?.boardId)return false; if(type==="mirror"&&!(mirror?.via&&mirror?.column))return false; const column={ key, label:clean, type, visible:true, connection:"", required:Boolean(required), defaultValue:String(defaultValue||""), options:optionList, ...((type==="dropdown"||type==="connect")&&multiple?{multiple:true}:{}), ...(type==="connect"?{link:{boardId:String(link.boardId)}}:{}), ...(type==="mirror"?{mirror:{via:mirror.via,column:mirror.column,show:mirror.show||"list"}}:{}) }; this.board.columns.push(column); this.rows.forEach((row)=>{row[key]=column.type==="checkbox"?false:this.isMultiColumn(column)?this.valueList(column.defaultValue):column.defaultValue;}); this.log(`Added ${clean} column`); this.save({op:"updateColumns",boardId:this.board.id,columnKey:key,affectsRecords:true}); return column; }
  // Name and description together (one change, one save).
  editColumn(key,{label,description=""}){const column=this.board.columns.find((item)=>item.key===key);const clean=String(label||"").trim();if(!column||!clean)return false;const text=String(description||"").trim().slice(0,500);if(column.label===clean&&(column.description||"")===text)return false;this.snapshot("Column edit undone");column.label=clean;if(text)column.description=text;else delete column.description;this.log(`Edited column ${clean}`);this.save({op:"updateColumns",boardId:this.board.id,columnKey:key});return true;}
  renameColumn(key, label) { const column=this.board.columns.find((item)=>item.key===key); const clean=String(label||"").trim(); if(!column||!clean)return false; this.snapshot("Column rename undone"); column.label=clean; this.log(`Renamed column to ${clean}`); this.save({op:"updateColumns",boardId:this.board.id,columnKey:key}); return true; }
  deleteColumn(key) { if(key==="serial")return false; const index=this.board.columns.findIndex((item)=>item.key===key); if(index<0)return false; this.snapshot("Column deletion undone"); const [column]=this.board.columns.splice(index,1); this.rows.forEach((row)=>{delete row[key];}); this.log(`Deleted ${column.label} column`); this.save({op:"updateColumns",boardId:this.board.id,columnKey:key,affectsRecords:true}); return true; }
  moveColumn(key, direction) { if(this.activeView){const order=this.orderedColumns.map((c)=>c.key),i=order.indexOf(key),t=i+(direction==="left"?-1:1);if(key==="serial"||i<0||t<1||t>=order.length)return false;[order[i],order[t]]=[order[t],order[i]];this.viewOrder=order;return true;} const index=this.board.columns.findIndex((item)=>item.key===key); const target=index+(direction==="left"?-1:1); if(key==="serial"||index<0||target<1||target>=this.board.columns.length)return false; this.snapshot("Column reorder undone"); [this.board.columns[index],this.board.columns[target]]=[this.board.columns[target],this.board.columns[index]]; this.save({op:"updateColumns",boardId:this.board.id,columnKey:key}); return true; }
  duplicateColumn(key) { const source=this.board.columns.find((item)=>item.key===key); if(!source)return false; this.snapshot("Column duplication undone"); const copy={...source,key:`custom_${Date.now()}_${Math.random().toString(36).slice(2,8)}`,label:`${source.label} copy`,required:false,options:[...source.options],...(source.colors?{colors:[...source.colors]}:{}),...(source.settings?{settings:{...source.settings}}:{})}; this.board.columns.splice(this.board.columns.indexOf(source)+1,0,copy); this.rows.forEach((row)=>{row[copy.key]=Array.isArray(row[source.key])?[...row[source.key]]:row[source.key]??copy.defaultValue;}); this.log(`Duplicated ${source.label} column`); this.save({op:"updateColumns",boardId:this.board.id,columnKey:copy.key,copyFrom:source.key,affectsRecords:true}); return copy; }
  updateColumnConfig(config) { this.snapshot("Column settings undone"); Object.entries(config).forEach(([key, value]) => { const column=this.board.columns.find((item)=>item.key===key); if(column)Object.assign(column,value); }); this.save({op:"updateColumns",boardId:this.board.id,columnKeys:Object.keys(config)}); }
  // Column display settings (G3 / D12): only when the server keeps them (/features columnSettings), checked with the shared
  // registry rules (ColumnTypes.cleanSettings, the same the server applies). Display only: no record value changes. One Undo
  // step. Returns true (saved), false (nothing changed or not available) or { error } (refused).
  get columnSettingsAvailable(){return Boolean(this.serverBacked&&this.features?.columnSettings===true&&columnRegistry()?.cleanSettings);}
  setColumnSettings(key,raw){
    if(!this.columnSettingsAvailable||this.board.source?.readOnly)return false;
    const column=this.board.columns.find((item)=>item.key===key);if(!column)return false;
    const checked=columnRegistry().cleanSettings(column.type,raw);if(!checked.ok)return {error:`Display settings ${checked.message}.`};
    if(JSON.stringify(column.settings||null)===JSON.stringify(checked.settings))return false;
    this.snapshot("Column format undone");
    if(checked.settings)column.settings=checked.settings;else delete column.settings;
    this.log(`Changed the display of column ${column.label}`);this.save({op:"updateColumns",boardId:this.board.id,columnKey:key});return true;
  }
  saveView(name) { const clean = name.trim(); if (!clean) return false; const view={ id: Date.now(), name: clean, status: this.status, query: this.query, grouped: this.grouped, sortDirection: this.sortDirection, view:this.currentView, visibleColumns:this.board.columns.filter(c=>c.visible!==false).map(c=>c.key), density:this.settings.density, sortKey:this.sortKey,quickFilter:this.quickFilter,showArchived:this.showArchived,columnOrder:this.board.columns.map(c=>c.key),columnWidths:Object.fromEntries(this.board.columns.map(c=>[c.key,c.width])) }; this.board.savedViews.push(view); this.activeSavedViewId=view.id; this.save({op:"updateViews",boardId:this.board.id}); return true; }
  // Opens a view: its type, filters, sorting, grouping and (if it has its own) visible columns. The board's columns —
  // order, widths, visibility in Main Table — are never changed by opening a view (older views that stored a column
  // order or widths simply use the board's).
  applyView(id) { const view = this.board.savedViews.find((item) => String(item.id) === String(this.idOf(id))); if (!view) return; this.clearReveal(); Object.assign(this, { status: view.status||"All", query: view.query||"", grouped: Boolean(view.grouped), groupBy: typeof view.groupBy==="string"?view.groupBy:"", personFilter: typeof view.personFilter==="string"?view.personFilter:"", sortDirection: view.sortDirection||"desc" }); this.currentView=["table","list","kanban","calendar"].includes(view.view)?view.view:"table"; this.viewHidden=this.hiddenFrom(view); this.viewOrder=Array.isArray(view.columnOrder)?[...view.columnOrder]:null; this.viewWidths=view.columnWidths&&typeof view.columnWidths==="object"?Object.fromEntries(Object.entries(view.columnWidths).filter(([,w])=>Number.isFinite(w)&&w>0)):null; this.sortKey=view.sortKey&&!this.mirrorQueryOff?.(this.board.columns.find((c)=>c.key===view.sortKey))?view.sortKey:""; /* m-3: a saved sort on a Mirror is not applied while Connect is on (the server never sorts by one either) */this.quickFilter=view.quickFilter||"all";this.showArchived=false;this.columnFilter=BoardModel.columnFilterFrom(view.columnFilter);this.manualSort=false; this.activeSavedViewId=view.id; this.viewFilter=view.filter||null; this.viewOrderBy=view.orderBy||null; const lifted=this.liftLegacy(view); Object.assign(this,{status:lifted.status,personFilter:lifted.personFilter,quickFilter:lifted.quickFilter,columnFilter:lifted.columnFilter,viewFilter:lifted.filter}); this.selected?.clear?.(); this.save({op:"updateUserState",boardId:this.board.id}); }
  resetMainView() { this.clearReveal(); this.viewFilter=null; this.viewOrderBy=null; this.serverView=null; this.viewHidden=null; this.viewOrder=null; this.viewWidths=null; this.sortKey="";this.quickFilter="all";this.columnFilter=null;this.query=""; this.status="All"; this.grouped=false; this.groupBy=""; this.personFilter=""; this.sortDirection="desc"; this.activeSavedViewId=null; this.showArchived=false; this.manualSort=Boolean(this.board?.manualOrder); }
  // Deleting a view removes only the view (its settings); records are never touched.
  deleteView(id) { if(!this.canManageView(this.board.savedViews.find((view)=>view.id===this.idOf(id))))return false; this.board.savedViews =this.board.savedViews.filter((view) => view.id !== this.idOf(id)); if(this.activeSavedViewId===this.idOf(id))this.resetMainView(); this.save({op:"updateViews",boardId:this.board.id}); }
  toggleRow(id) { this.selected.has(id) ? this.selected.delete(id) : this.selected.add(id); }
  log(text) { if (!this.board) return; const at = new Date().toISOString(); this.board.updatedAt=at; this.board.activity.unshift({ id: Date.now(), text, at }); this.board.activity = this.board.activity.slice(0, 80); if(!this.settings.muteActivity)this.notifications.unshift({ id: Date.now() + 1, text, boardId: this.board.id, workspaceId: this.workspace.id, at, read: false }); this.notifications = this.notifications.slice(0,50); }
  // ---- Views (Phase 5): "Main Table" plus the board's saved views (the existing board.savedViews, shared with
  // everyone who can see the board), shown as tabs. A view is mainly a column configuration of the SAME records:
  // which columns are hidden, their order and widths, plus filters and sorting; optionally a List, Kanban or Calendar
  // layout. While a view is open these apply on top of the board (overlay): the board's columns and data are never
  // changed by a view. Changes made in a view stay on this screen until "Save to this view".
  //   saved state: hiddenColumns [keys], columnOrder [keys] (optional), columnWidths {key: px} (optional), status,
  //   query, grouped, sortDirection, sortKey, quickFilter, view (layout). Older views stored visibleColumns instead
  //   of hiddenColumns; they are read as "every other column hidden".
  // New columns added to the board appear in every view (a view lists what it hides), at the end of a custom order.
  get activeView(){return this.activeSavedViewId!==null&&this.activeSavedViewId!==undefined&&this.board?this.board.savedViews.find((v)=>String(v.id)===String(this.activeSavedViewId))||null:null;}
  columnShown(c){if(this.activeView)return c.key==="serial"||!(this.viewHidden||[]).includes(c.key);return c.visible!==false;}
  // Columns in display order (a view's own order, if it has one; Item always first).
  get orderedColumns(){
    const cols=this.board.columns;
    if(!this.activeView||!Array.isArray(this.viewOrder))return cols;
    const pos=new Map(this.viewOrder.map((k,i)=>[k,i])), rank=(c)=>c.key==="serial"?-1:pos.has(c.key)?pos.get(c.key):10000+cols.indexOf(c);
    return [...cols].sort((a,b)=>rank(a)-rank(b));
  }
  columnWidthFor(c){const w=this.activeView&&this.viewWidths?this.viewWidths[c.key]:null;return Number.isFinite(w)&&w>0?w:null;}
  hiddenFrom(view){
    if(Array.isArray(view.hiddenColumns))return view.hiddenColumns.filter((k)=>k!=="serial");
    if(Array.isArray(view.visibleColumns))return this.board.columns.filter((c)=>c.key!=="serial"&&!view.visibleColumns.includes(c.key)).map((c)=>c.key);
    return [];
  }
  viewSnapshot(){
    const keys=new Set(this.board.columns.map((c)=>c.key));
    return {status:this.status||"All",query:this.query||"",grouped:Boolean(this.grouped),groupBy:this.groupBy||"",personFilter:this.personFilter||"",sortDirection:this.sortDirection||"desc",sortKey:this.sortKey||"",quickFilter:this.quickFilter||"all",view:this.currentView||"table",...(this.viewFilter?{filter:this.viewFilter}:{}),...this.columnFilterSetting(this.columnFilter),...(this.viewOrderBy?{orderBy:this.viewOrderBy}:{}),
      hiddenColumns:[...new Set(this.viewHidden||[])].filter((k)=>keys.has(k)).sort(),
      ...(Array.isArray(this.viewOrder)?{columnOrder:this.viewOrder.filter((k)=>keys.has(k))}:{}),
      ...(this.viewWidths&&Object.keys(this.viewWidths).length?{columnWidths:Object.fromEntries(Object.entries(this.viewWidths).filter(([k,w])=>keys.has(k)&&Number.isFinite(w)).sort(([a],[b])=>a.localeCompare(b)))}:{})};
  }
  savedSnapshot(v){
    const keys=new Set(this.board.columns.map((c)=>c.key)), widths=v.columnWidths&&typeof v.columnWidths==="object"?Object.entries(v.columnWidths).filter(([k,w])=>keys.has(k)&&Number.isFinite(w)):[];
    // T1: read the way the view opens (older settings as rules), so a view nobody changed never shows as changed.
    const l=this.liftLegacy(v);
    return {status:l.status,query:v.query||"",grouped:Boolean(v.grouped),groupBy:typeof v.groupBy==="string"?v.groupBy:"",personFilter:l.personFilter,sortDirection:v.sortDirection||"desc",sortKey:v.sortKey||"",quickFilter:l.quickFilter,view:v.view||"table",...(l.filter?{filter:l.filter}:{}),...this.columnFilterSetting(l.columnFilter),...(v.orderBy?{orderBy:v.orderBy}:{}),
      hiddenColumns:[...new Set(this.hiddenFrom(v))].filter((k)=>keys.has(k)).sort(),
      ...(Array.isArray(v.columnOrder)?{columnOrder:v.columnOrder.filter((k)=>keys.has(k))}:{}),
      ...(widths.length?{columnWidths:Object.fromEntries(widths.sort(([a],[b])=>a.localeCompare(b)))}:{})};
  }
  // The open view differs from what is saved (offers "Save to this view").
  get viewChanged(){const v=this.activeView;return v?JSON.stringify(this.viewSnapshot())!==JSON.stringify(this.savedSnapshot(v)):false;}
  static VIEW_TYPES=Object.freeze([["table","Table","layout"],["list","List","list"],["kanban","Kanban board","board"],["calendar","Calendar","calendar"]]);
  // A new view starts from Main Table's columns (or from another view's configuration when duplicating).
  // ---- Personal and shared views. A personal view is seen only by the person who made it (the server sends it to nobody
  // else); a shared view is seen by everyone on the board. Workspace Viewers may keep personal views only; changing a
  // shared view needs an editor (the server checks the same: routes/resources.js, board-schema normalizeSavedViews).
  get canEditSharedViews(){return this.workspace?.role!=="VIEWER";}
  // The server's switch (JARC_FEATURE_PERSONAL_VIEWS); local mode has no personal views.
  get personalViewsAvailable(){return Boolean(this.serverBacked&&this.features?.personalViews===true);}
  canManageView(v){return Boolean(v)&&(v.personal===true||this.canEditSharedViews);}
  // Made by the person reading (a view made here and not yet saved has no creator yet: it is theirs).
  isOwnView(v){return Boolean(v)&&(!v.createdBy||`user:${v.createdBy}`===String(this.me||"")||String(v.createdBy)===String(this.me||""));}
  setViewPersonal(id,personal){const v=this.board?.savedViews.find((x)=>String(x.id)===String(this.idOf(id)));if(!v||(personal&&!this.personalViewsAvailable)||!this.isOwnView(v)||(!personal&&!this.canEditSharedViews))return false;if(Boolean(v.personal)===Boolean(personal))return true;if(personal)v.personal=true;else delete v.personal;this.save({op:"updateViews",boardId:this.board.id});return true;}
  // Back to what the open view has saved (discards changes made on this screen; nothing is saved).
  revertActiveView(){const v=this.activeView;if(!v)return false;this.applyView(v.id);return true;}
  // A view by the ID in a link (?view=view_…): its server ID, or the ID it has on this page.
  viewByLinkId(token){const t=String(token||"");return t?(this.board?.savedViews||[]).find((v)=>String(v.id)===t||this.serverId(v.id)===t)||null:null;}
  createView(name,type="table",{from=null,personal=false}={}){
    const clean=String(name||"").trim().slice(0,60);
    if(!this.board||!clean||!["table","list","kanban","calendar"].includes(type)||this.board.savedViews.length>=50)return null;
    const base=from?this.savedSnapshot(from):{status:"All",query:"",grouped:false,sortDirection:"desc",sortKey:"",quickFilter:"all",view:type,hiddenColumns:this.board.columns.filter((c)=>c.key!=="serial"&&c.visible===false).map((c)=>c.key)};
    const view={id:Date.now(),name:clean,...base,view:from?base.view:type,...(this.personalViewsAvailable&&(personal||!this.canEditSharedViews)?{personal:true}:{})};
    this.board.savedViews.push(view);this.save({op:"updateViews",boardId:this.board.id});
    this.applyView(view.id);return view;
  }
  duplicateView(id){const v=this.board?.savedViews.find((x)=>String(x.id)===String(this.idOf(id)));return v?this.createView(this.uniqueViewName(`${v.name} copy`),v.view||"table",{from:v}):null;}
  openMainTable(){this.resetMainView();this.currentView="table";this.selected?.clear?.();this.save({op:"updateUserState",boardId:this.board?.id});}
  renameView(id,name){const v=this.board?.savedViews.find((x)=>String(x.id)===String(this.idOf(id)));const clean=String(name||"").trim().slice(0,60);if(!v||!clean||!this.canManageView(v))return false;if(v.name===clean)return true;v.name=clean;this.save({op:"updateViews",boardId:this.board.id});return true;}
  // Saves the open view's configuration into it (shared with the board: a versioned board update, so a colleague's
  // simultaneous change is never silently overwritten).
  // The Sort panel's "Save sort to this view" (review 12 minor 5): ONLY the sort (sortKey / sortDirection, orderBy for several
  // levels) is written to the stored view; its other unsaved changes (filters, columns) stay unsaved and still show as changed.
  saveViewSort(){const v=this.activeView;if(!v||!this.canManageView(v))return false;const snap=this.viewSnapshot();v.sortKey=snap.sortKey;v.sortDirection=snap.sortDirection;if(snap.orderBy)v.orderBy=snap.orderBy;else delete v.orderBy;this.save({op:"updateViews",boardId:this.board.id});return true;}
  saveActiveView(){const v=this.activeView;if(!v||!this.canManageView(v))return false;const snap=this.viewSnapshot();for(const k of ["visibleColumns","columnOrder","columnWidths","density","showArchived","columnFilter","filter"])delete v[k];Object.assign(v,snap);this.save({op:"updateViews",boardId:this.board.id});return true;}
  // Show or hide every column (Item always stays) — in the open view, or in Main Table for everyone.
  setAllColumnsVisible(visible){
    if(this.activeView){this.viewHidden=visible?[]:this.board.columns.filter((c)=>c.key!=="serial").map((c)=>c.key);return true;}
    const changes=Object.fromEntries(this.board.columns.filter((c)=>c.key!=="serial"&&(c.visible!==false)!==visible).map((c)=>[c.key,{visible}]));
    if(!Object.keys(changes).length)return false;this.updateColumnConfig(changes);return true;
  }
  uniqueViewName(base){const names=new Set((this.board?.savedViews||[]).map((v)=>v.name.toLowerCase()));if(!names.has(base.toLowerCase()))return base;for(let i=2;;i+=1)if(!names.has(`${base} ${i}`.toLowerCase()))return `${base} ${i}`;}
  // ---- Phase 6: bulk actions and spreadsheet editing. Each action is one undo step and one save (version-checked on
  // the server, so a colleague's newer change is reported as a conflict, never overwritten).
  selectRange(fromId,toId,on=true){const rows=this.visibleRows,a=rows.findIndex((r)=>String(r.id)===String(this.idOf(fromId))),b=rows.findIndex((r)=>String(r.id)===String(this.idOf(toId)));if(a<0||b<0)return 0;const [s,e]=a<b?[a,b]:[b,a];for(let i=s;i<=e;i+=1){if(on)this.selected.add(rows[i].id);else this.selected.delete(rows[i].id);}return e-s+1;}
  bulkArchive(ids,archived=true){
    const set=new Set(ids.map((id)=>this.idOf(id))), rows=this.rows.filter((r)=>set.has(r.id)&&Boolean(r.archived)!==archived);
    if(!rows.length)return 0;
    this.snapshot(archived?`Archive of ${rows.length} record${rows.length===1?"":"s"} undone`:`Restore of ${rows.length} record${rows.length===1?"":"s"} undone`);
    for(const r of rows){r.archived=archived;this.recordActivity(r,archived?"Record archived":"Record restored");this.selected.delete(r.id);}
    this.log(`${archived?"Archived":"Restored"} ${rows.length} records`);
    this.save({op:"updateRecords",boardId:this.board.id,recordIds:rows.map((r)=>r.id),fields:["archived"]});
    return rows.length;
  }
  // Copies the records' values (not their files, which belong to the original records).
  bulkDuplicate(ids){
    const set=new Set(ids.map((id)=>this.idOf(id))), sources=this.rows.filter((r)=>set.has(r.id));
    if(!sources.length)return [];
    this.snapshot(`Duplication of ${sources.length} record${sources.length===1?"":"s"} undone`);
    const base=Date.now()*1000, copies=sources.map((s,i)=>{const copy=JSON.parse(JSON.stringify(s));delete copy.version;delete copy.createdAt;delete copy.updatedAt;return {...copy,id:base+i,serial:`${s.serial} copy`,archived:false,pinned:false,activity:[]};});
    for(const c of [...copies].reverse())this.rows.unshift(c);
    this.manualSort=true;this.selected.clear();copies.forEach((c)=>this.selected.add(c.id));
    this.log(`Duplicated ${copies.length} records`);
    this.save({op:"createRecords",boardId:this.board.id,recordIds:copies.map((c)=>c.id)});
    return copies.map((c)=>c.id);
  }
  // Boards the selected records can move to: only where every column holding their data exists with the same type
  // (the target board's columns are never changed), and only records without files (files belong to the record and
  // can't move between boards yet).
  moveTargets(ids){
    const set=new Set(ids.map((id)=>this.idOf(id))), rows=this.rows.filter((r)=>set.has(r.id));
    const used=this.board.columns.filter((c)=>c.key!=="serial"&&c.type!=="files"&&rows.some((r)=>this.hasValue(r[c.key])));
    const files=this.boardFileCount?this.boardFileCount(this.board,{recordIds:[...set]}):0;
    return this.workspaces.filter((w)=>!w.archived).flatMap((w)=>w.boards.filter((b)=>b!==this.board&&!b.archived).map((b)=>{
      const missing=used.filter((c)=>!(b.columns||[]).some((t)=>t.key===c.key&&t.type===c.type&&Boolean(t.multiple)===Boolean(c.multiple)&&(c.type!=="connect"||String(t.link?.boardId)===String(c.link?.boardId))));
      const discussed=[...set].some((id)=>this.commentCount(id)>0);
      const blocked=this.relationMoveReason(b,rows);
      const reason=files?"Records with files can't move between boards yet.":discussed?"Records with updates can't move between boards yet.":blocked||(missing.length?`Needs matching column${missing.length===1?"":"s"}: ${missing.map((c)=>c.label).join(", ")}`:"");
      return {board:b,workspace:w,reason};
    }));
  }
  // Connect / Mirror and moves (doc 25 finding 6). A move is a copy on the target board + a delete here, so: (1) a record whose
  // Connect column this person can't open (restricted: the server left its links out) would lose those links unseen — refused;
  // (2) a Connect column of the same key on the target must link the SAME board (IDs of one board never land in a column of
  // another); a Mirror of the same key must follow the same Connect column and show the same thing. The server checks every
  // linked ID again on the copy (existence, archived, the mover's access) and refuses new Connect / Mirror columns it shouldn't add.
  // (3) Connect switched off (server-backed, /features connectBoards not true): the server refuses any write that changes links
  // and any new Connect / Mirror column, so a record whose Connect cells hold links can't be copied, and a single move that would
  // add this board's Connect / Mirror columns to the target (addsColumns) can't either — both refused here, before anything is
  // sent. Records with empty Connect cells move (the browser leaves those empty cells out of the copy, ResourceApiAdapter).
  relationMoveReason(target,rows=null,{addsColumns=false}={}){
    const rel=(this.board.columns||[]).filter((c)=>c.type==="connect"||c.type==="mirror");
    if(!rel.length)return "";
    if(this.serverBacked&&this.features?.connectBoards!==true){
      const linked=rel.filter((c)=>c.type==="connect").find((c)=>(rows||[]).some((r)=>this.valueList(r?.[c.key]).length));
      if(linked)return `Connect columns are switched off: records with links in "${linked.label||linked.key}" can't move between boards.`;
      const absent=addsColumns&&rel.find((c)=>!(target.columns||[]).some((t)=>t.key===c.key));
      if(absent)return `Connect columns are switched off: "${absent.label||absent.key}" can't be added to ${target.name||"that board"}.`;
    }
    // Connect on: the server move decides (it refuses with 403 only when a restricted column holds a value, which the browser can't
    // see) and drops links of a broken column; the browser refusal stays as it was while Connect is off.
    if(!this.serverMoves&&(rel.some((c)=>this.relatedAccess?.(c.key)==="restricted")||(this.storage?.restrictedColumns?.(this.board.id)||[]).length))return "Records with links you can't open can't move between boards.";
    const clash=rel.find((c)=>{const t=(target.columns||[]).find((x)=>x.key===c.key);if(!t)return false;if(t.type!==c.type)return true;return c.type==="connect"?String(t.link?.boardId)!==String(c.link?.boardId):JSON.stringify(t.mirror||null)!==JSON.stringify(c.mirror||null);});
    return clash?`"${clash.label||clash.key}" links a different board there.`:"";
  }
  bulkMove(ids,boardId){
    const target=this.moveTargets(ids).find((t)=>String(t.board.id)===String(boardId));
    if(!target||target.reason)return 0;
    const set=new Set(ids.map((id)=>this.idOf(id))), rows=this.rows.filter((r)=>set.has(r.id));
    this.snapshot(`Move of ${rows.length} record${rows.length===1?"":"s"} undone`);
    for(const r of rows){if(target.board.records.some((x)=>x.id===r.id))r.id=this.nextRecordId();target.board.records.push(r);this.recordActivity(r,"Moved to "+target.board.name);}
    this.board.records=this.rows.filter((r)=>!rows.includes(r));this.selected.clear();
    this.log(`Moved ${rows.length} records to ${target.board.name}`);
    this.save({op:"moveRecord",boardId:this.board.id,targetBoardId:target.board.id,recordIds:rows.map((r)=>r.id)});
    return rows.length;
  }
  // Several cells at once (paste, clear): changes = [{ id, field, value }] with values already validated.
  updateCells(changes,label="Paste undone"){
    const byId=new Map(this.rows.map((r)=>[String(r.id),r])), cols=new Set(this.board.columns.map((c)=>c.key));
    const valid=changes.filter((c)=>byId.has(String(this.idOf(c.id)))&&cols.has(c.field));
    if(!valid.length)return 0;
    this.snapshot(label);
    const ids=new Set(), fields=new Set();
    for(const c of valid){const row=byId.get(String(this.idOf(c.id)));row[c.field]=c.value;ids.add(row.id);fields.add(c.field);}
    for(const id of ids)this.recordActivity(byId.get(String(id)),`Changed ${[...fields].map((f)=>this.board.columns.find((c)=>c.key===f)?.label||f).join(", ")}`);
    this.log(`Updated ${valid.length} cells`);
    this.save({op:"updateRecords",boardId:this.board.id,recordIds:[...ids],fields:[...fields]});
    return valid.length;
  }
  static INVALID=Symbol("invalid");
  // Pasted text → a value for this column, or BoardModel.INVALID. Labels must already exist (paste never creates them);
  // People, Files, Group, Connect and Mirror cells can't be pasted into.
  pasteValue(column,text){
    const bad=BoardModel.INVALID, t=String(text??"").replace(/\r/g,"").trim();
    // FU-O2-CONNECT: links are made only with the link picker; pasted text (names or IDs) never creates or replaces a link.
    if(["owner","files","group","connect","mirror"].includes(column.type))return bad;
    if(t==="")return column.type==="checkbox"?false:this.isMultiColumn(column)?[]:"";
    switch(column.type){
      case "number":{const n=Number(t.replace(/[,\s]/g,""));return Number.isFinite(n)?String(n):bad;}
      case "date":{if(/^\d{4}-\d{2}-\d{2}$/.test(t)&&!Number.isNaN(Date.parse(`${t}T00:00:00Z`)))return t;const d=new Date(t);return Number.isNaN(d.getTime())?bad:`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`;}
      case "checkbox":return /^(true|yes|y|1|x|checked|done)$/i.test(t)?true:/^(false|no|n|0|unchecked)$/i.test(t)?false:bad;
      case "status":case "priority":case "dropdown":{
        const opts=this.effectiveOptions(column), pick=(v)=>opts.find((o)=>o.toLowerCase()===v.trim().toLowerCase());
        if(this.isMultiColumn(column)){const hits=t.split(/[,;]/).map((s)=>s.trim()).filter(Boolean).map(pick);return hits.length&&hits.every(Boolean)?[...new Set(hits)]:bad;}
        return pick(t)||bad;
      }
      case "email":return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t)?t:bad;
      case "link":return /^https?:\/\/\S+$/i.test(t)?t:bad;
      case "phone":return /^[+()\d\s.-]{3,40}$/.test(t)?t:bad;
      default:return t.slice(0,10000);
    }
  }
  copyValue(row,column){
    const v=row?.[column.key];
    if(column.type==="checkbox")return v?"TRUE":"FALSE";
    if(column.type==="files")return (this.attachmentsFor?.(row.id,column.key)||[]).map((a)=>a.name).join(", ");
    if(this.isMultiColumn(column)||Array.isArray(v))return this.valueText(column,v);
    return String(v??"").replace(/[\t\n]+/g," ");
  }
  updateSetting(key, value) { this.settings[key] = value; this.save({op:"updateUserState"}); }
  updateProfile(values) { Object.assign(this.profile, values); const parts=this.profile.name.trim().split(/\s+/); this.profile.initials=(parts[0]?.[0] || "U") + (parts[1]?.[0] || ""); this.profile.initials=this.profile.initials.toUpperCase(); this.save({op:"updateUserState"}); }
  syncUsername(username) { const name=String(username || "medtek").trim().toLowerCase(); this.profile.name=name; this.profile.initials=(name[0] || "M").toUpperCase(); this.save({op:"updateUserState"}); }
  setAvatar(dataUrl) { this.profile.avatar = dataUrl; this.save({op:"updateUserState"}); }
  toggleFavorite(boardId, workspaceId = this.currentWorkspaceId) { const space=this.workspaces.find((item)=>item.id===workspaceId); const board=space?.boards.find((item)=>item.id===boardId); if (!board) return; board.favorite=!board.favorite; this.save({op:"updateUserState",boardId}); }
  updateBoardDescription(value) { this.board.description=String(value).trim(); this.log("Updated the board description"); this.save({op:"updateBoard",boardId:this.board.id}); }
  markAllNotificationsRead() { this.notifications.forEach((item)=>{item.read=true;}); this.save({op:"updateUserState"}); }
  clearNotifications() { this.notifications=[]; this.save({op:"updateUserState"}); }
  bulkUpdate(ids, field, value) { const targets=new Set(ids.map((id)=>this.idOf(id))); this.snapshot(`Bulk ${field} change undone`); this.rows.forEach((row)=>{ if(targets.has(row.id)){row[field]=value;this.recordActivity(row,"Changed "+field);} }); this.log(`Updated ${field} on ${targets.size} records`); this.save({op:"updateRecords",boardId:this.board.id,recordIds:[...targets],fields:[field]}); }
  createBackup() { return JSON.parse(JSON.stringify({version:11,exportedAt:new Date().toISOString(),workspaces:this.workspaces,currentWorkspaceId:this.currentWorkspaceId,currentBoardId:this.currentBoardId,settings:this.settings,profile:this.profile,notifications:this.notifications,recentBoards:this.recentBoards,recentRecords:this.recentRecords,recentCommands:this.recentCommands,members:this.members})); }

  restoreBackup(data) {
    if (this.storage.adapter?.mode === "resource") throw new Error("Restoring a backup isn't available while you're working on shared server data. Use it in local mode.");
    this.validateBackup(data); // throws a readable reason; nothing is applied unless the whole backup is valid
    this.snapshot("Backup restore undone");this.workspaces=JSON.parse(JSON.stringify(data.workspaces));this.currentWorkspaceId=data.currentWorkspaceId||this.workspaces[0].id;this.currentBoardId=data.currentBoardId||this.workspaces[0].boards[0]?.id||"";this.settings={...this.settings,...data.settings};this.profile={...this.profile,...data.profile};this.notifications=data.notifications||[];this.recentBoards=data.recentBoards||[];this.recentRecords=data.recentRecords||[];this.recentCommands=data.recentCommands||[];this.members=data.members||this.members;this.normalizeBoards();this.screen="home";this.save({op:"replaceAll",reason:"restore"});
  }

  importRows(rows, mapping=null) {
    if(!Array.isArray(rows))throw Error("Import must contain a list of records.");
    const result=this.validateImport(rows,mapping); if(!result.valid.length)throw Error("No valid records to import. Map a non-empty record name.");
    this.snapshot("Import undone");
    const at=new Date().toISOString(); result.valid.forEach(row=>this.rows.push({...row,id:this.nextRecordId(),createdAt:at,updatedAt:at}));
    this.log("Imported "+result.valid.length+" records");this.save({op:"createRecords",boardId:this.board.id,count:result.valid.length});return result;
  }
  validateImport(rows, mapping=null) {
    const valid=[],issues=[];
    rows.forEach((source,index)=>{
      const row={}; let reason="";
      this.board.columns.forEach(c=>{
        // O-2: Files cells take files only by upload; an exported CSV's file names (or "[not loaded]") are not imported.
        if(c.type==="files"){row[c.key]="";return;}
        // FU-O2-CONNECT: links are never imported (an exported CSV holds display names and markers, not links). The cell is left
        // out entirely, so nothing is sent for it, whether Connect is switched on or off.
        if(c.type==="connect"||c.type==="mirror")return;
        const key=mapping?mapping[c.key]:Object.keys(source).find(k=>k.toLowerCase()===c.key.toLowerCase()||k.toLowerCase()===c.label.toLowerCase());
        const value=key?source[key]:c.defaultValue;if(value!==null&&typeof value==="object"&&!(Array.isArray(value)&&this.isMultiColumn(c))){reason=c.label+" has an unsupported nested value";return;}
        // People and multi-select columns: "A, B" (or a list) becomes several values; names match colleagues where possible.
        if(this.isMultiColumn(c)){row[c.key]=[...new Set((Array.isArray(value)?value:String(value??"").split(/[,;]/)).map((v)=>String(v).trim()).filter((v)=>v&&v!=="Unassigned").map((v)=>c.type==="owner"?this.personRef(v):v))];if(c.required&&!row[c.key].length)reason=c.label+" is required";return;}
        row[c.key]=c.type==="checkbox"?[true,"true","yes","1",1].includes(value):String(value??"");
        if(c.required&&!String(row[c.key]).trim())reason=c.label+" is required";
        if(row[c.key]&&c.type==="number"&&!Number.isFinite(Number(row[c.key])))reason=c.label+" must be a number";
        if(row[c.key]&&c.type==="date"&&(!/^\d{4}-\d{2}-\d{2}$/.test(row[c.key])||Number.isNaN(new Date(row[c.key]).getTime())||new Date(row[c.key]).toISOString().slice(0,10)!==row[c.key]))reason=c.label+" must use YYYY-MM-DD";
      });
      if(reason)issues.push({row:index+2,reason});else valid.push(row);
    });return {valid,issues};
  }
  nextRecordId(){let id=Date.now()*1000+Math.floor(Math.random()*1000);while(this.rows.some(r=>r.id===id))id++;return id;}
  recordActivity(row,text){const at=new Date().toISOString();row.updatedAt=at;row.activity=[...(row.activity||[]),{at,text,by:this.profile.name}].slice(-50);}
  matchesQuickFilter(row){
    if(this.quickFilter==="mine")return this.isMine(row[this.ownerColumn?.key]);
    if(this.quickFilter==="due")return this.isDueSoon(row,this.dueColumn()?.key);
    if(this.quickFilter==="recent")return row.updatedAt && Date.now()-new Date(row.updatedAt).getTime()<7*86400000;
    return true;
  }
  isDueSoon(row,key="dueDate"){const value=row[key];if(!value)return false;const days=(new Date(value+"T00:00:00")-new Date(new Date().toDateString()))/86400000;return days>=0&&days<=7&&!row.archived&&!row.boardArchived&&!row.workspaceArchived;}
  archiveWorkspace(id,archived=true){const w=this.workspaces.find(w=>w.id===id);if(!w)return; if(archived&&this.workspaces.filter(w=>!w.archived).length<2)throw Error("Keep at least one active workspace.");this.snapshot("Workspace archive undone");w.archived=archived;if(archived&&this.currentWorkspaceId===id)this.switchWorkspace(this.workspaces.find(w=>!w.archived).id);this.save({op:"updateWorkspace",workspaceId:id,fields:["archived"]});}
  moveRecordToBoard(id,boardId){const row=this.rows.find(r=>r.id===this.idOf(id));const target=this.workspaces.flatMap(w=>w.boards).find(b=>b.id===boardId);if(!row||!target||target===this.board)return false;const blocked=this.relationMoveReason(target,[row],{addsColumns:true});if(blocked)return blocked;this.snapshot("Record move undone");this.board.columns.forEach(c=>{if(!target.columns.some(t=>t.key===c.key))target.columns.push(JSON.parse(JSON.stringify(c)));});if(target.records.some(r=>r.id===row.id))row.id=this.nextRecordId();target.records.push(row);this.board.records=this.rows.filter(r=>r!==row);this.recordActivity(row,"Moved to "+target.name);this.log("Moved record to "+target.name);this.save({op:"moveRecord",boardId:this.board.id,targetBoardId:boardId,recordId:row.id});return true;}
  rememberRecord(row){this.recentRecords=[{id:row.id,boardId:this.board.id,workspaceId:this.workspace.id},...this.recentRecords.filter(r=>r.id!==row.id||r.boardId!==this.board.id)].slice(0,8);this.save({op:"updateUserState"});}
  rememberCommand(command){this.recentCommands=[command,...this.recentCommands.filter(c=>c!==command)].slice(0,5);this.save({op:"updateUserState"});}
  resizeColumn(key,width){if(this.activeView){if(this.board.columns.some((c)=>c.key===key))this.viewWidths={...(this.viewWidths||{}),[key]:Math.max(100,Math.min(600,width))};return;}const column=this.board.columns.find(c=>c.key===key);if(column){column.width=Math.max(100,Math.min(600,width));this.save({op:"updateColumns",boardId:this.board.id,columnKey:key});}}

  // --- Backup validation (Stage 5). Checks the whole file before anything is applied and explains the first problem.
  // Accepts the current backup format (version 11) and older backups without a version or without board columns.
  validateBackup(data){
    const fail=(reason)=>{throw new Error(`This backup can't be restored: ${reason}`);};
    const isObject=(v)=>v!==null&&typeof v==="object"&&!Array.isArray(v);
    const isId=(v)=>typeof v==="string"&&/^[A-Za-z0-9_-]{1,100}$/.test(v);
    const isRecordId=(v)=>(Number.isSafeInteger(v)&&v>0)||isId(v);
    const isText=(v,max=500)=>typeof v==="string"&&v.length<=max;
    const isColor=(v)=>v===undefined||v===""||(typeof v==="string"&&/^#[0-9a-f]{3,8}$/i.test(v));
    const isPrimitive=(v)=>v===null||["string","number","boolean"].includes(typeof v);
    const flatList=(v)=>Array.isArray(v)&&v.every((item)=>isObject(item)&&Object.values(item).every(isPrimitive));
    const types=new Set(this.columnTypes.map((t)=>t.type)), views=["table","list","kanban","calendar"];
    if(!isObject(data))fail("the file is not a JARC backup.");
    if(data.version!==undefined&&!(Number.isInteger(data.version)&&data.version>=1&&data.version<=11))fail("it was made by an unsupported version of JARC.");
    if(!Array.isArray(data.workspaces)||!data.workspaces.length)fail("it contains no workspaces.");
    const workspaceIds=new Set(); let boards=0, records=0;
    data.workspaces.forEach((w,wi)=>{
      const where=`workspace ${wi+1}`;
      if(!isObject(w))fail(`${where} is not a workspace.`);
      if(!isId(w.id)||workspaceIds.has(w.id))fail(`${where} has a missing, invalid or duplicate ID.`); workspaceIds.add(w.id);
      if(!isText(w.name,200)||!w.name.trim())fail(`${where} has no valid name.`);
      if(!isColor(w.color))fail(`workspace "${w.name}" has an invalid colour.`);
      if((w.icon!==undefined&&!isText(w.icon,4))||(w.description!==undefined&&!isText(w.description,5000)))fail(`workspace "${w.name}" has an invalid icon or description.`);
      if(!Array.isArray(w.boards))fail(`workspace "${w.name}" has no board list.`);
      const boardIds=new Set();
      w.boards.forEach((b,bi)=>{
        boards+=1; const bw=`board ${bi+1} in "${w.name}"`;
        if(!isObject(b))fail(`${bw} is not a board.`);
        if(!isId(b.id)||boardIds.has(b.id))fail(`${bw} has a missing, invalid or duplicate ID.`); boardIds.add(b.id);
        if(!isText(b.name,200)||!b.name.trim())fail(`${bw} has no valid name.`);
        if(b.description!==undefined&&!isText(b.description,5000))fail(`board "${b.name}" has an invalid description.`);
        if(b.lastView!==undefined&&!views.includes(b.lastView))fail(`board "${b.name}" has an unknown view.`);
        if(!Array.isArray(b.records))fail(`board "${b.name}" has no record list.`);
        if(b.columns!==undefined){
          if(!Array.isArray(b.columns)||!b.columns.length)fail(`board "${b.name}" has an empty or invalid column list.`);
          const keys=new Set();
          b.columns.forEach((c)=>{
            if(!isObject(c)||!isId(c.key)||keys.has(c.key))fail(`board "${b.name}" has a column with a missing, invalid or duplicate key.`); keys.add(c.key);
            if(!isText(c.label,200))fail(`board "${b.name}" has a column without a valid name.`);
            if(!types.has(c.type))fail(`board "${b.name}" uses an unsupported column type "${String(c.type).slice(0,30)}".`);
            if(c.options!==undefined&&(!Array.isArray(c.options)||c.options.some((o)=>!isText(o,200))))fail(`column "${c.label}" in "${b.name}" has invalid options.`);
            if((c.defaultValue!==undefined&&!isPrimitive(c.defaultValue))||(c.width!==undefined&&c.width!==null&&!Number.isFinite(c.width)))fail(`column "${c.label}" in "${b.name}" has invalid settings.`);
          });
          const primary=b.columns.find((c)=>c.key==="serial");
          if(!primary)fail(`board "${b.name}" has no primary Item column.`);
          if(primary.type!=="text")fail(`board "${b.name}" has a primary column that is not text.`);
        }
        if(b.groups!==undefined&&(!Array.isArray(b.groups)||b.groups.some((g)=>!isText(g,200))))fail(`board "${b.name}" has invalid groups.`);
        if(b.activity!==undefined&&!flatList(b.activity))fail(`board "${b.name}" has invalid activity history.`);
        if(b.savedViews!==undefined&&(!Array.isArray(b.savedViews)||b.savedViews.some((v)=>!isObject(v)||!isRecordId(v.id)||!isText(v.name,200)||["visibleColumns","columnOrder"].some((k)=>v[k]!==undefined&&(!Array.isArray(v[k])||!v[k].every(isId))))))fail(`board "${b.name}" has invalid saved views.`);
        const recordIds=new Set();
        b.records.forEach((r,ri)=>{
          records+=1; const rw=`record ${ri+1} in "${b.name}"`;
          if(!isObject(r))fail(`${rw} is not a record.`);
          if(!isRecordId(r.id)||recordIds.has(r.id))fail(`${rw} has a missing, invalid or duplicate ID.`); recordIds.add(r.id);
          for(const [key,value] of Object.entries(r)){
            if(key==="activity"){if(!flatList(value))fail(`${rw} has invalid history.`);continue;}
            if(!isPrimitive(value))fail(`${rw} has an unsupported value in "${key.slice(0,40)}".`);
            if(typeof value==="string"&&value.length>100000)fail(`${rw} has a value that is too long.`);
          }
        });
      });
    });
    if(data.currentWorkspaceId!=null&&data.currentWorkspaceId!==""&&!isId(data.currentWorkspaceId))fail("the selected workspace ID is invalid.");
    if(data.currentBoardId!=null&&data.currentBoardId!==""&&!isId(data.currentBoardId))fail("the selected board ID is invalid.");
    if(data.settings!==undefined&&(!isObject(data.settings)||!Object.values(data.settings).every(isPrimitive)||!isColor(data.settings.accentColor)))fail("its settings are invalid.");
    if(data.profile!==undefined){
      if(!isObject(data.profile)||!Object.values(data.profile).every(isPrimitive)||!isColor(data.profile.color))fail("its profile is invalid.");
      if(data.profile.avatar&&!/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(data.profile.avatar))fail("its profile photo is not a supported image.");
    }
    for(const key of ["notifications","recentBoards","recentRecords","members"])if(data[key]!==undefined&&!flatList(data[key]))fail(`its ${key} list is invalid.`);
    if(data.members?.some((m)=>!isId(m.id)))fail("a member has an invalid ID.");
    if([...(data.recentBoards||[]),...(data.recentRecords||[]),...(data.notifications||[])].some((x)=>(x.boardId!==undefined&&!isId(x.boardId))||(x.workspaceId!==undefined&&!isId(x.workspaceId))))fail("its recent items refer to invalid IDs.");
    if(data.recentCommands!==undefined&&(!Array.isArray(data.recentCommands)||!data.recentCommands.every((c)=>isText(c,100))))fail("its recent commands are invalid.");
    return {workspaces:data.workspaces.length,boards,records};
  }
  // Rejects imports that are too large or not flat records, before any preview or change.
  assertImportable(rows){
    if(!Array.isArray(rows)||!rows.length)throw new Error("The file must contain a non-empty list of records.");
    if(rows.length>IMPORT_LIMITS.rows)throw new Error(`This import has ${rows.length.toLocaleString()} records. Import at most ${IMPORT_LIMITS.rows.toLocaleString()} at a time.`);
    rows.forEach((row,i)=>{
      if(!row||typeof row!=="object"||Array.isArray(row))throw new Error(`Record ${i+1} is not a set of named fields.`);
      const entries=Object.entries(row);
      if(entries.length>IMPORT_LIMITS.fields)throw new Error(`Record ${i+1} has more than ${IMPORT_LIMITS.fields} fields.`);
      for(const [key,value] of entries){
        if(value!==null&&typeof value==="object")throw new Error(`Record ${i+1} has a nested value in "${String(key).slice(0,40)}". Use plain text, numbers or true/false.`);
        if(String(value??"").length>IMPORT_LIMITS.cellLength)throw new Error(`Record ${i+1} has a value longer than ${IMPORT_LIMITS.cellLength.toLocaleString()} characters in "${String(key).slice(0,40)}".`);
      }
    });
    return true;
  }

  // --- Column schema helpers. Records stay flat objects keyed by column key; nothing here migrates stored data.
  // ---- Files columns. Attachments live on the server beside the record (never in its values).
  filesAvailable(){return typeof this.storage?.adapter?.uploadAttachment==="function";}
  serverId(id){const resolved=this.storage?.adapter?.resolve?.(id);return String(resolved??id);}
  attachmentUrl(id,options){return this.storage?.adapter?.attachmentUrl?.(id,options)||"";}
  attachmentsFor(recordId,key){
    if(!this.attachmentIndex){this.attachmentIndex=new Map();for(const a of this.attachments.values()){const k=`${a.recordId}:${a.columnKey}`;if(!this.attachmentIndex.has(k))this.attachmentIndex.set(k,[]);this.attachmentIndex.get(k).push(a);}for(const list of this.attachmentIndex.values())list.sort((x,y)=>String(x.createdAt).localeCompare(String(y.createdAt))||String(x.id).localeCompare(String(y.id)));}
    return this.attachmentIndex.get(`${this.serverId(recordId)}:${key}`)||[];
  }
  replaceAttachments(items,match){for(const [id,a] of this.attachments)if(match(a))this.attachments.delete(id);for(const a of items)this.attachments.set(a.id,a);this.attachmentIndex=null;}
  // Files on a board (optionally only in one column, or on some records), for delete confirmations.
  boardFileCount(board,{columnKey=null,recordIds=null}={}){const boardId=this.serverId(board.id),records=recordIds?new Set(recordIds.map((id)=>this.serverId(id))):null;let n=0;for(const a of this.attachments.values())if(String(a.boardId)===boardId&&(!columnKey||a.columnKey===columnKey)&&(!records||records.has(String(a.recordId))))n+=1;return n;}
  addAttachment(a){this.attachments.set(a.id,a);this.attachmentIndex=null;this.attachmentStamps.set(String(a.recordId),Date.now());}
  removeAttachment(id){const a=this.attachments.get(id);if(a)this.attachmentStamps.set(String(a.recordId),Date.now());this.attachments.delete(id);this.attachmentIndex=null;}
  // One record's files, freshly read from the server.
  replaceRecordAttachments(recordId,items){this.replaceAttachments(items,(a)=>String(a.recordId)===String(recordId));this.attachmentStamps.set(String(recordId),Date.now());}
  // A board's files as read when the request started (startedAt). Records whose files changed since then keep their
  // newer list: a slow board-wide answer never brings back an older state.
  replaceBoardAttachments(boardId,items,startedAt){const newer=(rid)=>(this.attachmentStamps.get(String(rid))||0)>=startedAt;this.replaceAttachments(items.filter((a)=>!newer(a.recordId)),(a)=>String(a.boardId)===String(boardId)&&!newer(a.recordId));}
  columnType(type){return this.columnTypes.find((item)=>item.type===type);}
  // Options a brand-new column starts with. Existing columns with no stored options keep their legacy defaults.
  newColumnOptions(type){const r=columnRegistry();if(r)return r.newOptions(type);return type==="status"?["New","In Progress","Waiting","Completed","Cancelled"]:type==="priority"?["Low","Medium","High","Critical"]:[];}
  effectiveOptions(column){if(!column)return [];if(column.type==="group")return [...this.board.groups];if(column.options?.length)return [...column.options];const r=columnRegistry();if(r)return r.fallbackOptions(column.type);return column.type==="status"?["New","In Progress","Waiting","Completed","Cancelled","Review","Defective","Clear"]:column.type==="priority"?["Low","Medium","High","Critical"]:[];}
  hasValue(value){return Array.isArray(value)?value.length>0:value!==undefined&&value!==null&&value!==false&&String(value).trim()!=="";}
  // Several values in one cell: People always, Dropdown when set to "multiple". Stored as a list of strings.
  isMultiColumn(column){return column?.type==="owner"||column?.type==="connect"||(column?.type==="dropdown"&&column.multiple===true);}
  // ---- Connect boards / Mirror columns (server: services/related-service.js). A Connect cell holds the server IDs of
  // linked records on another board; their names and the Mirror values are asked for in batches, for the rows on screen,
  // and kept briefly (RELATED_TTL). Nothing is copied: a change on the linked board shows at the next read. The server
  // decides what each person may see; a board they can't open comes back "restricted" and shows no names or values.
  // Reading linked names and mirror values works whenever the server has them; adding or editing links needs the switch
  // (JARC_FEATURE_CONNECT_BOARDS): while it is off, existing Connect columns are shown read-only.
  get relationsReadable(){return Boolean(this.serverBacked&&typeof this.storage?.related==="function");}
  get relationsAvailable(){return this.relationsReadable&&this.features?.connectBoards===true&&this.features?.connectStatus!=="unavailable";}
  // Connect on: record moves between boards go through the server's move route (links kept, ResourceApiAdapter.moveRecords).
  // JARC_FEATURE_CONNECT_BOARDS on (whatever the link index's readiness): the Connect-on texts. Restricted columns (deleted or not)
  // show "Restricted", Connect on or off (owner decision 2026-12-04; superseded the Connect-on "Linked board unavailable" of 2026-12-01).
  get connectOn(){return this.features?.connectBoards===true;}
  // D-35-1 (doc 35 F1): R7 doesn't offer Mirror configuration (the server refuses it: MIRROR_CONFIG_ENABLED). Mirror v1 lifts both.
  get mirrorConfigAvailable(){return false;}
  // Owner requirement (2026-12-01): Mirror columns can't be filtered, sorted, counted (facets) or searched while Connect is on (their
  // values live on another board and may be incomplete). Switch off: the menus of 197f2d9.
  mirrorQueryOff(column){return this.connectOn===true&&column?.type==="mirror";}
  get serverMoves(){return this.relationsAvailable&&this.storage?.adapter?.serverMove===true;}
  static RELATED_TTL=30000;
  static RELATED_RETRIES=3; // I-1: follow-ups per omitted row before it is marked unavailable
  relatedState(){return (this.relatedStore||={values:new Map(),names:new Map(),access:new Map(),wanted:new Set(),pending:new Set(),timer:null});}
  // A row's mirror values ({ key: value }), or undefined while they're on their way (asked for now if missing or old).
  relatedFor(row){
    const s=this.relatedState(),id=this.serverId(row.id),hit=s.values.get(id);
    if((!hit||Date.now()-hit.at>BoardModel.RELATED_TTL)&&/^[0-9a-f]{24}$/.test(id)&&this.relationsReadable){s.wanted.add(id);if(!s.timer)s.timer=setTimeout(()=>this.flushRelated(),80); /* rows that come into view together (scrolling) share one request */}
    return hit?.values;
  }
  linkedName(id){return this.relatedState().names.get(String(id))||null;}
  // A row's mirror values already here (never asks the server: export reads many rows).
  relatedCached(row){return this.relatedState().values.get(this.serverId(row.id))?.values;}
  // Why a row's Connect / Mirror value is incomplete (the server's partial reason), or null when it is complete.
  // cell-limit is reported per column; only the rows whose own Connect cell holds more than 100 links are cut.
  // A count Mirror's two counts for this row ({ linkedRecords, nonEmptyValues }), or null.
  // A Mirror list cut for display ({ shown, total, shortened }; total counts authorized items only), or null. Presentation only.
  relatedListTruncated(row,key){const t=this.relatedState().values.get(this.serverId(row.id))?.listTruncated?.[key];return t&&typeof t==="object"?t:null;}
  relatedCounts(row,key){const c=this.relatedState().values.get(this.serverId(row.id))?.counts?.[key];return c&&typeof c==="object"?c:null;}
  relatedPartial(row,key){
    const hit=this.relatedState().values.get(this.serverId(row.id));if(!hit)return null;
    if(hit.cut)return "rows";
    if(hit.tooLarge)return "payload-limit";
    if(hit.incomplete&&Object.hasOwn(hit.incomplete,key))return String(hit.incomplete[key]);
    const p=hit.partial||{};if(!Object.hasOwn(p,key))return null;
    const why=String(p[key]);if(why!=="cell-limit")return why;
    const column=(this.board?.columns||[]).find((c)=>c.key===key),via=column?.type==="mirror"?column.mirror?.via:key;
    return (Array.isArray(row?.[via])?row[via].length:0)>BoardModel.RELATED_PER_CELL?why:null;
  }
  static RELATED_PER_CELL=100;
  // This board's columns the server didn't fill in for this person: restricted (no access to the linked board) or
  // unavailable (a mirror of a Connect/Mirror column, or of a column that no longer exists).
  // "broken": a Connect column whose linked board was deleted (from /related or the records page's brokenColumns); "connect-broken":
  // a Mirror that follows one. Both are shown empty with an explanation, never as a lock.
  // The state every screen and the CSV show for a Connect / Mirror column (owner decision 2026-12-04: authorization first, from the
  // server only). FIRST the server's restrictedColumns (records pages and /related answers, so it holds before the first /related
  // answer and after a failed one): restricted, or broken / connect-broken only when the server's brokenColumns (sent solely to a
  // reader authorized for the deleted board's former context) name the column or its Connect column. Then the /related state.
  accessState(key){const known=this.storage?.restrictedColumns?.(this.board?.id);if(known?.has?.(key)){const column=(this.board?.columns||[]).find((c)=>c.key===key),gone=this.storage?.brokenColumns?.(this.board?.id);if(gone?.has?.(column?.type==="mirror"?column.mirror?.via:key))return column?.type==="mirror"?"connect-broken":"broken";return "restricted";}return this.relatedAccess(key);}
  // D-35-2 (JARC_MIRROR_COLUMNS): "mirror-off" / "mirror-out-of-scope" come only from the server's unavailableReasons, which it
  // sends only to a reader who passed host AND linked-board access (restricted comes first there too). Never inferred here.
  // Precedence: restricted → broken / connect-broken → the two Mirror states → generic unavailable.
  relatedAccess(key){const a=this.relatedState().access.get(String(this.board?.id));if(a?.restricted.has(key))return "restricted";if(a?.broken?.has(key)||this.storage?.brokenColumns?.(this.board?.id)?.has?.(key))return "broken";const why=a?.reasons?.[key];if(why==="connect-broken")return "connect-broken";if(a?.unavailable.has(key)&&(why==="mirror-off"||why==="mirror-out-of-scope"))return why;return a?.unavailable.has(key)?"unavailable":null;}
  linkedBoardArchived(key){const t=String((this.board?.columns||[]).find((c)=>c.key===key)?.link?.boardId||"");if(this.relatedState().access.get(String(this.board?.id))?.archived?.has(key))return true;return this.workspaces.some((w)=>w.boards.some((b)=>String(this.serverId(b.id))===t&&(b.archived||w.archived)));}
  // FU-O2-CONNECT, for messages only (the server decides what is allowed): can links be added in this Connect column with the link
  // picker now? Not while Connect is off or in local mode, nor when its linked board is restricted, deleted, unavailable or archived.
  linkPickerUsable(column){return column?.type==="connect"&&this.relationsAvailable&&!this.accessState(column.key)&&!this.linkedBoardArchived(column.key);}
  // Will this Mirror column show values once its links are added? Only said when its Connect column takes links and the server has
  // answered for this board without reporting the Mirror restricted, unavailable or switched off.
  mirrorFillsFromLinks(column){return column?.type==="mirror"&&this.linkPickerUsable((this.board?.columns||[]).find((c)=>c.key===column.mirror?.via))&&this.relatedState().access.has(String(this.board?.id))&&!this.accessState(column.key);}
  // Did /related answer completely for this row's column (no error, row not cut, no partial reason for the column)? Only then is a
  // linked ID without a name a record that no longer exists; otherwise its name may simply not have been included.
  relatedKnown(row,key){const hit=this.relatedState().values.get(this.serverId(row.id));return Boolean(hit&&!hit.error&&!hit.cut&&!hit.tooLarge&&!(hit.incomplete&&Object.hasOwn(hit.incomplete,key))&&!Object.hasOwn(hit.partial||{},key)&&!Object.hasOwn(hit.partial||{},"_rows"));}
  async flushRelated(){
    const s=this.relatedState(),board=this.board;s.timer=null;
    // At most 200 per request; the overflow is re-queued (S0-B: never dropped until the next redraw).
    const all=[...s.wanted].filter((id)=>!s.pending.has(id)),ids=all.slice(0,200);s.wanted=new Set(all.slice(200));
    if(s.wanted.size)s.timer=setTimeout(()=>this.flushRelated(),80);
    if(!board||!ids.length||!board.columns.some((c)=>c.type==="connect"))return;
    ids.forEach((id)=>s.pending.add(id));
    try{
      const r=await this.storage.related(board.id,ids),at=Date.now();
      for(const map of Object.values(r.linked||{}))for(const [id,v] of Object.entries(map))s.names.set(id,v);
      // C3.0-a: why a column can't be shown (unavailableReasons): "broken" = its linked board was deleted, "connect-broken" = a Mirror
      // following such a column. Only keys and fixed reasons: no IDs, no names.
      const reasons=r.unavailableReasons&&typeof r.unavailableReasons==="object"?r.unavailableReasons:{},broken=new Set([...(Array.isArray(r.broken)?r.broken:[]),...Object.keys(reasons).filter((k)=>reasons[k]==="broken")]);
      // C3.0-b: Connect columns whose linked board (or its workspace) is archived — existing links read, new ones are refused.
      s.access.set(String(board.id),{restricted:new Set(r.restricted||[]),unavailable:new Set(r.unavailable||[]),broken,reasons,archived:new Set(Array.isArray(r.archived)?r.archived:[])});
      // S0-B: names learned earlier for a column that is restricted now (access revoked) are forgotten.
      for(const key of r.restricted||[])for(const row of this.rows||[])for(const id of (Array.isArray(row?.[key])?row[key]:[]))s.names.delete(String(id));
      // S0-B: a bound the server hit (cell-limit, linked-limit, target-boards, time-budget, mirror-limit, rows) is kept with the
      // rows of that request, so their Connect / Mirror cells say "partial" instead of looking complete.
      const partial=r.partial&&typeof r.partial==="object"?r.partial:{},rowsCut=Object.hasOwn(partial,"_rows");
      // F6 (doc 35 §8): rowsUnavailable = rows too large for the response budget even alone: shown as partial, not asked again.
      const tooLarge=new Set(Array.isArray(r.rowsUnavailable)?r.rowsUnavailable.map(String):[]);
      // Owner requirement (aggregates): incomplete = this row's Connect / Mirror keys that couldn't be resolved completely (no value
      // is shown for them, only the partial mark); counts = { linkedRecords, nonEmptyValues } of a count Mirror.
      const inc=r.incomplete&&typeof r.incomplete==="object"?r.incomplete:{},cnt=r.counts&&typeof r.counts==="object"?r.counts:{},cap=r.listTruncated&&typeof r.listTruncated==="object"?r.listTruncated:{};
      for(const id of ids)s.values.set(id,{at,values:r.values?.[id]||{},partial,cut:rowsCut&&!Object.hasOwn(r.values||{},id)&&!tooLarge.has(String(id)),...(tooLarge.has(String(id))?{tooLarge:true}:{}),...(inc[id]?{incomplete:inc[id]}:{}),...(cnt[id]?{counts:cnt[id]}:{}),...(cap[id]?{listTruncated:cap[id]}:{})});
      // F6 continuation: rows the server left out for the byte budget (`omitted`) are asked for again at once (first in the next
      // request, so each follow-up makes progress); they show as partial meanwhile.
      // I-1 (review 32b): at most RELATED_RETRIES follow-ups per row; after that the row is marked unavailable for this read (like
      // rowsUnavailable) and asked for again only when it expires (RELATED_TTL). A returned row resets its count.
      const retries=(s.retries||=new Map());
      for(const id of ids)if(Object.hasOwn(r.values||{},id))retries.delete(id);
      const again=[];
      for(const id of (Array.isArray(r.omitted)?r.omitted:[]).map(String).filter((x)=>ids.includes(x))){const n=(retries.get(id)||0)+1;retries.set(id,n);if(n>BoardModel.RELATED_RETRIES){const hit=s.values.get(id);if(hit){hit.cut=false;hit.tooLarge=true;}retries.delete(id);}else again.push(id);}
      if(again.length){again.forEach((id)=>s.wanted.add(id));if(!s.timer)s.timer=setTimeout(()=>this.flushRelated(),80);}
    }catch{const at=Date.now();for(const id of ids)s.values.set(id,{at,values:{},error:true});}
    // Only the Connect/Mirror cells on screen are redrawn (AppController.patchRelationCells), not the whole board.
    // Matched by ID, not object: the board object is replaced when the server's copy replaces the saved one while this request is
    // in flight; that redraw found these rows pending (no new request), so without the event their cells stayed "loading".
    finally{ids.forEach((id)=>s.pending.delete(id));if(this.board&&String(this.board.id)===String(board.id))window.dispatchEvent(new CustomEvent("jarc-related",{detail:{boardId:board.id}}));}
  }
  // After a change here or a live change elsewhere: those rows (or everything) are asked for again.
  invalidateRelated(rowId=null){const s=this.relatedState();if(rowId===null)s.values.clear();else s.values.delete(this.serverId(rowId));}
  // Every answer counts as expired (asked for again on the next draw) but stays on screen until the fresh one arrives.
  expireRelated(){for(const hit of this.relatedState().values.values())hit.at=0;}
  // Records of the linked board for the picker: by name (contains), 20 at a time, straight from the server (nothing cached,
  // nothing added to the board on screen).
  // → { items: [{ id, name }], next } (next: the cursor for "Load more", or null).
  async linkableRecords(column,text="",cursor=null){const out=await this.storage.linkable(column.link.boardId,String(text||"").trim().slice(0,200),cursor);return Array.isArray(out)?{items:out,next:null}:{items:out?.items||[],next:out?.next||null};}
  // Boards (this person can open) with a Connect column that links to this board: deleting records / the board removes those links.
  // Only what this browser already knows (board settings); nothing is asked of the server and no count of links is shown.
  inboundLinkBoards(boardId=this.board?.id){const id=String(this.serverId(boardId));return this.workspaces.flatMap((w)=>w.boards).filter((b)=>String(this.serverId(b.id))!==id&&(b.columns||[]).some((c)=>c.type==="connect"&&String(c.link?.boardId)===id));}
  // Does deleting records of this board (or the board) touch links? Connect on only; off, no warning (nothing is cleaned up).
  deletionTouchesLinks(boardId=this.board?.id,{board=false}={}){if(!this.relationsAvailable)return false;const b=this.workspaces.flatMap((w)=>w.boards).find((x)=>String(x.id)===String(boardId));return this.inboundLinkBoards(boardId).length>0||(board&&(b?.columns||[]).some((c)=>c.type==="connect"));}
  // The boards a Connect column can link to: every board this person can open (the server checks again).
  get linkableBoards(){return this.workspaces.filter((w)=>!w.archived).flatMap((w)=>w.boards.filter((b)=>!b.archived).map((b)=>({id:this.serverId(b.id),name:b.name,workspace:w.name,columns:b.columns||[]}))).filter((b)=>/^[0-9a-f]{24}$/.test(b.id));}
  valueList(value){return Array.isArray(value)?value.filter((v)=>typeof v==="string"&&v.trim()):this.hasValue(value)&&typeof value!=="boolean"&&value!=="Unassigned"?[String(value)]:[];}
  // A People entry: a signed-in colleague ("user:<id>", named from the directory) or older plain text.
  isUserRef(value){return /^user:[0-9a-f]{24}$/.test(String(value));}
  // Until the directory has loaded, a person shows as "…" rather than a misleading "Unknown user".
  personLabel(value){if(this.isUserRef(value)){const p=this.people.get(value);return p?(p.isYou?`${p.displayName} (you)`:p.displayName):this.peopleLoaded?"Unknown user":"…";}return String(value);}
  personName(value){return this.isUserRef(value)?(this.people.get(value)?.displayName||(this.peopleLoaded?"Unknown user":"…")):String(value);}
  // Text of a cell for search, sorting, export and summaries.
  valueText(column,value){if(column?.type==="connect")return this.valueList(value).map((id)=>this.linkedName(id)?.name??"linked record").join(", "); // names for search, sorting and export; IDs never shown
  if(column&&this.isMultiColumn(column)||Array.isArray(value))return this.valueList(value).map((v)=>this.personName(v)).join(", ");if(typeof value==="boolean")return value?"Yes":"";return String(value??"");}
  sortText(column,value){if(column?.type==="checkbox")return value?"1":"0";return this.valueText(column,value);}
  // Is this cell assigned to me? (my user reference, or older text: my initials, name or email)
  isMine(value){const mine=[this.me,this.profile.initials,this.profile.name,this.profile.email].filter(Boolean);return this.valueList(value).some((v)=>mine.includes(v));}
  // A label's colour: the column's own colour for it, or "" (the app picks one).
  optionColor(column,option){const i=this.effectiveOptions(column).indexOf(option);return (i>=0&&column?.colors?.[i])||"";}
  // A name or email from an import → that colleague's reference, or the text itself when no one matches.
  personRef(text){const t=String(text).trim().toLowerCase();for(const [id,p] of this.people)if(p.displayName.toLowerCase()===t||(p.email&&p.email.toLowerCase()===t))return id;return String(text).trim();}
  setPeople(items,me=null){this.people=new Map((items||[]).map((p)=>[p.id,{displayName:p.displayName,email:p.email||"",isYou:Boolean(p.isYou)}]));this.peopleLoaded=true;if(me)this.me=me;}
  // Notification feed (resource mode): unread = newer than when I last marked everything read, and not my own change.
  feedUnread(item){return item.actorId!==this.me&&(!this.feedSeenAt||String(item.at)>this.feedSeenAt);}
  markFeedRead(){this.feedSeenAt=new Date().toISOString();this.save({op:"updateUserState"});}
  columnUsage(key){return this.rows.filter((row)=>this.hasValue(row[key])).length;}
  uniqueColumnLabel(base){const used=new Set(this.board.columns.map((c)=>c.label.toLowerCase()));let label=base,n=2;while(used.has(label.toLowerCase()))label=`${base} ${n++}`;return label;}
  // Due-date column: legacy dueDate key, then a date column labelled "due", then the first date column.
  dueColumn(board=this.board){const dates=(board?.columns||[]).filter((c)=>c.type==="date");return dates.find((c)=>c.key==="dueDate")||dates.find((c)=>/due/i.test(c.label))||dates[0];}

  // Can an existing value be kept when a column becomes `type`? Empty values always fit.
  valueFits(value,type){
    if(!this.hasValue(value))return true;
    if(Array.isArray(value))return !["number","date","checkbox"].includes(type)||(value.length===1&&this.valueFits(value[0],type));
    const text=String(value).trim();
    if(type==="number")return Number.isFinite(Number(text));
    if(type==="date")return /^\d{4}-\d{2}-\d{2}$/.test(text)&&!Number.isNaN(new Date(text+"T00:00:00").getTime());
    if(type==="checkbox")return value===true||["true","yes","1"].includes(text.toLowerCase());
    return typeof value!=="boolean"; // text-like types keep any string; a ticked checkbox has no text equivalent
  }
  // The value a cell keeps when its column changes (same rules as the server's convertValue).
  convertValue(value,type,{multiple=false}={}){
    const toMulti=type==="owner"||(type==="dropdown"&&multiple);
    if(Array.isArray(value)||toMulti){
      const list=this.valueList(value);
      if(toMulti)return list;
      if(!list.length)return type==="checkbox"?false:"";
      const plain=list.map((v)=>this.personName(v));
      if(["number","date","checkbox"].includes(type))return this.convertValue(plain.length===1?plain[0]:"",type);
      return ["status","priority","dropdown"].includes(type)?plain[0]:plain.join(", ");
    }
    const fits=this.valueFits(value,type);
    if(type==="checkbox")return fits&&this.hasValue(value);
    return !fits||typeof value==="boolean"?"":value;
  }
  // Dropdown: one value per cell, or several. Switching keeps every value (several → one keeps the first).
  setColumnMultiple(key,multiple){
    const column=this.board.columns.find((c)=>c.key===key);
    if(!column||column.type!=="dropdown"||Boolean(column.multiple)===Boolean(multiple))return false;
    this.snapshot(`${column.label} change undone`);
    this.rows.forEach((row)=>{if(row[key]!==undefined)row[key]=this.convertValue(row[key],"dropdown",{multiple});});
    if(multiple)column.multiple=true;else delete column.multiple;
    this.log(`${column.label} now allows ${multiple?"several values":"one value"}`);
    this.save({op:"updateColumns",boardId:this.board.id,columnKey:key,affectsRecords:true,modeChange:true});
    return true;
  }
  typeChangeImpact(key,type){const column=this.board.columns.find((c)=>c.key===key);if(!column)return 0;return this.rows.filter((row)=>!this.valueFits(row[key],type)).length;}
  changeColumnType(key,type){
    const column=this.board.columns.find((c)=>c.key===key);
    if(!column||column.key==="serial"||column.type===type||!this.columnType(type))return false;
    if(column.type==="files"||type==="files")return false; // files can't be converted to or from values
    this.snapshot(`${column.label} type change undone`);
    let cleared=0;
    this.rows.forEach((row)=>{
      const value=row[key],fits=this.valueFits(value,type);
      if(this.hasValue(value)&&!fits)cleared+=1;
      row[key]=this.convertValue(value,type,{multiple:false});
    });
    // A dropdown only offers its own options, so keep existing values selectable.
    if(type==="dropdown")column.options=[...new Set([...(column.options||[]),...this.rows.flatMap((row)=>this.valueList(row[key]))])];
    if(!["status","priority","dropdown"].includes(type))delete column.colors;
    // Display settings follow the new type, as on the server (keys it doesn't define are dropped; Undo restores them).
    if(column.settings){const kept=columnRegistry()?.settingsForType?.(type,column.settings)||null;if(kept)column.settings=kept;else delete column.settings;}
    delete column.multiple;
    if(!this.valueFits(column.defaultValue,type)||Array.isArray(column.defaultValue))column.defaultValue="";
    const from=this.columnType(column.type)?.label||column.type;
    column.type=type;
    this.log(`Changed ${column.label} from ${from} to ${this.columnType(type).label}`);this.save({op:"updateColumns",boardId:this.board.id,columnKey:key,affectsRecords:true});
    return {cleared};
  }

  // Option editing. items: [{from: original option or null for new, to: new text, color?}] in the new order; options
  // left out are removed. Values using a renamed option follow it; a removed option is cleared (or drops out of a list).
  optionsEditPlan(key,items){
    const column=this.board.columns.find((c)=>c.key===key);if(!column)return null;
    const previous=this.effectiveOptions(column),kept=items.filter((i)=>String(i.to||"").trim());
    const removed=previous.filter((option)=>!kept.some((i)=>i.from===option));
    const renames=new Map(kept.filter((i)=>i.from&&i.from!==i.to.trim()).map((i)=>[i.from,i.to.trim()]));
    const options=[],colors=[];
    for(const i of kept){const name=i.to.trim();if(options.includes(name))continue;options.push(name);const before=i.from==null?-1:previous.indexOf(i.from);colors.push(i.color!==undefined?i.color:before>=0?(column.colors?.[before]||""):"");}
    const one=(v)=>renames.has(v)?renames.get(v):removed.includes(v)?"":v;
    const mapValue=(v)=>Array.isArray(v)?[...new Set(v.map(one).filter(Boolean))]:one(v);
    return {column,options,colors:colors.some(Boolean)?colors:null,removed,renames,mapValue,affected:this.rows.filter((row)=>this.valueList(row[key]).some((v)=>removed.includes(v))).length};
  }
  editColumnOptions(key,items){
    const plan=this.optionsEditPlan(key,items);
    if(!plan||!["status","dropdown","priority"].includes(plan.column.type)||!plan.options.length)return false;
    this.snapshot(`${plan.column.label} options change undone`);
    this.rows.forEach((row)=>{if(row[key]!==undefined)row[key]=plan.mapValue(row[key]);});
    plan.column.defaultValue=plan.mapValue(plan.column.defaultValue);
    if(plan.colors)plan.column.colors=plan.colors;else delete plan.column.colors;
    plan.column.options=plan.options;
    this.log(`Updated ${plan.column.label} options`);this.save({op:"updateColumns",boardId:this.board.id,columnKey:key,optionItems:items.map((i)=>({from:i.from??null,to:String(i.to||""),...(i.color!==undefined?{color:i.color}:{})})),affectsRecords:true});
    return {cleared:plan.affected};
  }
  // Basic per-column filter: {key, op, value}. On Main Table it lasts for the session, like the status filter and search; a
  // saved view keeps it as one text setting, columnFilter (JSON), because the server keeps a view's settings flat (no
  // nested objects besides filter and orderBy). Releases before this one ignore that setting and leave it in the view.
  static COLUMN_FILTER_OPS=Object.freeze(["in","checked","unchecked","contains","equals","eq","gt","lt","on","before","after","empty","not-empty"]);
  static COLUMN_FILTER_MAX=1000; // the server's limit for one text setting of a view
  static columnFilterText(f){return f?JSON.stringify({key:f.key,op:f.op,value:f.value}):"";}
  static columnFilterFrom(text){
    let f=null; try{f=typeof text==="string"&&text?JSON.parse(text):null;}catch{return null;}
    const value=f?.value, ok=Boolean(f)&&typeof f.key==="string"&&f.key!==""&&BoardModel.COLUMN_FILTER_OPS.includes(f.op)&&(typeof value==="string"||(Array.isArray(value)&&value.every((v)=>typeof v==="string")));
    return ok?{key:f.key,op:f.op,value:Array.isArray(value)?[...value]:value}:null;
  }
  // A column filter as a view setting, while its column is on the board (a deleted column's filter drops out).
  columnFilterSetting(f){return f&&this.board?.columns.some((c)=>c.key===f.key)?{columnFilter:BoardModel.columnFilterText(f)}:{};}
  matchesColumnFilter(row){
    const filter=this.columnFilter, column=filter&&this.board?.columns.find((c)=>c.key===filter.key); if(!column)return true;
    const value=row[column.key], list=this.valueList(value), text=Array.isArray(value)?this.valueText(column,value):String(value??"").trim(), wanted=filter.value;
    switch(filter.op){
      case "in": return (Array.isArray(wanted)?wanted:[wanted]).some((w)=>Array.isArray(value)?list.includes(w):w===text);
      case "checked": return Boolean(value)===true;
      case "unchecked": return !value;
      case "contains": return text.toLowerCase().includes(String(wanted||"").toLowerCase());
      case "equals": return text.toLowerCase()===String(wanted||"").trim().toLowerCase();
      case "eq": return this.hasValue(value)&&Number(text)===Number(wanted);
      case "gt": return this.hasValue(value)&&Number(text)>Number(wanted);
      case "lt": return this.hasValue(value)&&Number(text)<Number(wanted);
      case "on": return text===wanted;
      case "before": return this.hasValue(value)&&text<wanted;
      case "after": return this.hasValue(value)&&text>wanted;
      case "empty": return !this.hasValue(value);
      case "not-empty": return this.hasValue(value);
      default: return true;
    }
  }
  // ---- T1: one filter model. The view's conditions (viewFilter, the server's { op, rules, groups } shape) are the single
  // state that the toolbar's Filter (quick) and ▾ (advanced) panels, the Person button, the chips and the column header's
  // Filter… shortcut all read and write. Older settings (status, personFilter, quickFilter mine / due, columnFilter) are read
  // as rules when a view opens (liftLegacy); a view that is never re-saved keeps them stored exactly as they were. New saves
  // write `filter`, which every older release already reads, so going back to an older release keeps the same records.
  static FILTER_LIMITS=Object.freeze({rules:25,groups:10,depth:3,values:100,value:500,text:6000}); // the server's (domain/record-filter.js MAX; text: ?filter= as JSON)
  static filterRules(f){return f?[...(f.rules||[]),...(f.groups||[]).flatMap((g)=>BoardModel.filterRules(g))]:[];}
  static filterLeafCount(f){return BoardModel.filterRules(f).length;}
  // The first limit the server would refuse, in words a person can act on; "" when the conditions fit.
  static filterLimitError(f){
    if(!f)return "";
    const L=BoardModel.FILTER_LIMITS;let groups=0,deep=false;
    const walk=(n,depth)=>{const kids=n.groups||[];if(kids.length&&depth>=L.depth)deep=true;groups+=kids.length;kids.forEach((g)=>walk(g,depth+1));};
    walk(f,0);
    const rules=BoardModel.filterRules(f);
    if(rules.length>L.rules)return `A filter can have at most ${L.rules} conditions (this one has ${rules.length}).`;
    if(groups>L.groups)return `A filter can have at most ${L.groups} groups (this one has ${groups}).`;
    if(deep)return `Groups can be nested at most ${L.depth} levels deep.`;
    if(rules.some((r)=>(r.values||[]).length>L.values))return `A condition can list at most ${L.values} values.`;
    if(rules.some((r)=>(r.values||[]).some((v)=>String(v).length>L.value)))return `A value can be at most ${L.value} characters long.`;
    // The server refuses ?filter= longer than this (validation/resources.js parseJsonParam), on lists, counts and Quick counts alike.
    const size=JSON.stringify(f).length;
    if(size>L.text)return `These conditions are too long to apply (${size.toLocaleString("en-US")} characters; at most ${L.text.toLocaleString("en-US")}). Remove some values or shorten long ones.`;
    return "";
  }
  // A node, or null when it has nothing left (an empty filter is no filter).
  static filterNode(op,rules,groups){const g=(groups||[]).filter(Boolean);return (rules||[]).length||g.length?{op:op==="or"?"or":"and",rules:[...(rules||[])],...(g.length?{groups:g}:{})}:null;}
  // The column header's Filter… choice as a rule (the same mapping a large board has always sent to the server, with the
  // checkbox and number comparisons the condition editor uses).
  static ruleFromColumnFilter(cf){
    if(!cf||typeof cf.key!=="string"||!cf.key)return null;
    const v=cf.value, one=[String(Array.isArray(v)?v[0]??"":v??"")];
    const map={in:["in",(Array.isArray(v)?v:[v]).map(String)],checked:["checked"],unchecked:["unchecked"],contains:["contains",one],equals:["equalsText",one],eq:["eq",one],gt:["gt",one],lt:["lt",one],on:["in",one],before:["before",one],after:["after",one],empty:["empty"],"not-empty":["notEmpty"]}[cf.op];
    if(!map||(map[1]&&!map[1].length))return null;
    return {key:cf.key,cmp:map[0],...(map[1]?{values:map[1]}:{})};
  }
  // Back the other way, for the column header's dialog (null when the rule is one only the advanced panel can show).
  static columnFilterFromRule(rule,column){
    if(!rule||!column)return null;
    const v=rule.values||[],choice=["status","priority","dropdown","owner","group"].includes(column.type);
    if(rule.cmp==="in"&&choice)return {key:rule.key,op:"in",value:[...v]};
    if(rule.cmp==="in"&&column.type==="date"&&v.length===1)return {key:rule.key,op:"on",value:v[0]};
    const map={checked:"checked",unchecked:"unchecked",contains:"contains",equalsText:"equals",eq:"eq",gt:"gt",lt:"lt",before:"before",after:"after",empty:"empty",notEmpty:"not-empty"};
    const op=map[rule.cmp];if(!op||v.length>1)return null;
    return {key:rule.key,op,value:["empty","not-empty","checked","unchecked"].includes(op)?"":String(v[0]??"")};
  }
  static isDueRule(r,key){return Boolean(r)&&r.key===key&&r.cmp==="datePreset"&&r.values?.[0]==="nextDays"&&String(r.values?.[1])==="7";}
  // A view's stored settings read as one filter. Returns { filter, status, personFilter, quickFilter, columnFilter }: what
  // became rules is reset to its default; what can't be a rule stays as it was (quickFilter "recent": the server filters
  // updatedAt only from a fixed date). If the lifted filter wouldn't fit the server's limits nothing is lifted.
  liftLegacy(v){
    const board=this.board, cols=board?.columns||[], has=(k)=>cols.some((c)=>c.key===k);
    const status=v?.status||"All", person=typeof v?.personFilter==="string"?v.personFilter:"", quick=v?.quickFilter||"all";
    const cf=v&&typeof v.columnFilter==="object"&&v.columnFilter?v.columnFilter:BoardModel.columnFilterFrom(v?.columnFilter);
    const base=v?.filter&&typeof v.filter==="object"?v.filter:null;
    const asIs={filter:base,status,personFilter:person,quickFilter:quick,columnFilter:cf&&has(cf.key)?cf:null};
    if(!board)return asIs;
    const st=cols.find((c)=>c.type==="status"), ow=cols.find((c)=>c.type==="owner");
    const extra=[], keep={status:"All",personFilter:"",quickFilter:"all",columnFilter:null};
    if(status!=="All"){if(st)extra.push({key:st.key,cmp:"in",values:[String(status)]});else keep.status=status;}
    if(person){if(ow)extra.push({key:ow.key,cmp:"in",values:[person]});else keep.personFilter=person;}
    // Owner decision (release prep): only settings whose condition gives the SAME records on both paths are lifted (status and
    // person: exact equality, in the browser and on the server alike). The older "My records" (it also matches the person's
    // initials, name and email), "Due soon" (local midnight + 7 days) and column filter (the browser trims the cell) stay
    // settings of their own and keep production's matching on each path: a complete board filters them here as before, a large
    // board sends the same condition as before (serverQuery). Opening or saving a view never rewrites them.
    if(quick!=="all")keep.quickFilter=quick;
    if(cf&&has(cf.key))keep.columnFilter=cf; // a deleted column's filter drops out, as before
    if(!extra.length)return {...keep,filter:base};
    const filter=!base?{op:"and",rules:extra}:base.op!=="or"?BoardModel.filterNode("and",[...(base.rules||[]),...extra],base.groups):{op:"and",rules:extra,groups:[base]};
    return BoardModel.filterLimitError(filter)?asIs:{...keep,filter};
  }
  // How many conditions are on (the Filter badge): every rule, plus older settings that are still separate. Never a record count.
  get filterConditionCount(){return BoardModel.filterLeafCount(this.liveViewFilter)+(this.quickFilter!=="all"?1:0)+(this.status!=="All"&&this.statusColumn?1:0)+(this.personFilter&&this.ownerColumn?1:0)+(this.columnFilter?1:0);}
  get filtersActive(){return Boolean(this.query||this.liveViewFilter||this.status!=="All"||this.quickFilter!=="all"||this.columnFilter||this.personFilter);}
  // Quick controls edit the top level of an AND list (or a single condition). A top-level OR is shown, never edited, there.
  get quickEditable(){const f=this.viewFilter;return !f||f.op!=="or"||((f.rules||[]).length+(f.groups||[]).length)<=1;}
  // The top-level rules (chips) and how many conditions only the advanced panel shows.
  // T2: a date column's several periods (a group joined by "any of these" on that column only) are a quick choice too (FilterValues).
  get quickProjection(){const f=this.liveViewFilter;if(!f)return {rules:[],groups:[],advanced:0,readOnly:false};if(!this.quickEditable)return {rules:[],groups:[],advanced:BoardModel.filterLeafCount(f),readOnly:true};const rules=f.rules||[],FV=typeof FilterValues!=="undefined"?FilterValues:null,byKey=new Map((this.board?.columns||[]).map((c)=>[c.key,c]));const groups=FV?(f.groups||[]).map((g,index)=>({index,node:g})).filter(({node})=>{const k=node.rules?.[0]?.key,c=byKey.get(k);return c&&FV.groupChoice(node,c);}):[];return {rules,groups,advanced:BoardModel.filterLeafCount(f)-rules.length-groups.reduce((n,g)=>n+(g.node.rules||[]).length,0),readOnly:false};}
  removeTopGroup(index){const f=this.viewFilter;if(!f||!this.quickEditable)return false;const groups=[...(f.groups||[])];if(!(index>=0&&index<groups.length))return false;groups.splice(index,1);this.setViewFilter(BoardModel.filterNode(f.op,f.rules,groups));return true;}
  // T2: the rows every setting except the view's conditions keeps (archived, search text, older separate settings): what Quick
  // filter counts start from on a completely loaded board (FilterValues.localFacets).
  quickBaseRows(){
    const query=this.query.trim().toLowerCase();
    return this.rows.filter((row)=>(this.showArchived?row.archived:!row.archived)&&(this.status==="All"||!this.statusColumn||row[this.statusColumn.key]===this.status)&&this.matchesQuickFilter(row)&&(!this.personFilter||!this.ownerColumn||this.valueList(row[this.ownerColumn.key]).includes(this.personFilter))&&this.matchesColumnFilter(row)&&(!query||this.board.columns.some((column)=>this.valueText(column,row[column.key]).toLowerCase().includes(query))||(BoardModel.isRecordId(query)&&this.recordIdOf(row)===query)));
  }
  quickRule(key){const f=this.viewFilter;if(!f||!this.quickEditable||!key)return null;return (f.rules||[]).find((r)=>r.key===key&&r.cmp==="in")||null;}
  // Sets (or with no values removes) the first top-level `in` rule of a column. Never touches any other condition.
  setQuickRule(key,values){
    if(!key||!this.quickEditable)return false;
    const f=this.viewFilter, rules=[...(f?.rules||[])], i=rules.findIndex((r)=>r.key===key&&r.cmp==="in"), list=[...new Set((values||[]).map(String))];
    if(list.length){const r={key,cmp:"in",values:list};if(i>=0)rules[i]=r;else rules.push(r);}else if(i>=0)rules.splice(i,1);else return false;
    const next=BoardModel.filterNode("and",rules,f?.groups);if(BoardModel.filterLimitError(next))return false;
    this.setViewFilter(next);return true;
  }
  // Removes one top-level condition (a chip). Only where the quick controls may edit.
  removeTopRule(index){
    const f=this.viewFilter;if(!f||!this.quickEditable)return false;const rules=[...(f.rules||[])];if(!(index>=0&&index<rules.length))return false;
    rules.splice(index,1);this.setViewFilter(BoardModel.filterNode(f.op,rules,f.groups));return true;
  }
  // The status menu's choice: one label, or "All" when there is none (several labels chosen elsewhere: listed, none ticked).
  get quickStatus(){const st=this.statusColumn;if(this.status!=="All")return this.status;const r=st?this.quickRule(st.key):null;return !r?"All":r.values.join(", ");}
  setQuickStatus(value){const st=this.statusColumn;if(!st||BoardModel.longLegacy(this,st))return false;this.status="All";this.setQuickRule(st.key,value&&value!=="All"?[value]:[]);return true;}
  // The Person button: the people chosen ("@me" = whoever is viewing), several at once (any of them).
  get quickPeople(){const ow=this.ownerColumn,r=ow?this.quickRule(ow.key):null,list=[...(r?.values||[])];if(this.personFilter&&ow&&!list.includes(this.personFilter))list.push(this.personFilter);return list;}
  // An older view's status / person setting longer than a condition holds (FILTER_LIMITS.value) is never lifted into the filter
  // (liftLegacy) and keeps applying exactly as its own setting, in the browser and as an `also` condition on the server
  // (applied filters take longer values: domain/record-filter.js QUERY_VALUE_MAX). Quick choices never drop it silently.
  static longLegacy(m,column){const max=BoardModel.FILTER_LIMITS.value;return Boolean(column)&&((column===m.statusColumn&&m.status!=="All"&&String(m.status).length>max)||(column===m.ownerColumn&&Boolean(m.personFilter)&&String(m.personFilter).length>max));}
  togglePerson(id){const ow=this.ownerColumn;if(!ow||!id||BoardModel.longLegacy(this,ow))return false;const now=this.quickPeople,on=now.includes(id);this.personFilter="";return this.setQuickRule(ow.key,on?now.filter((p)=>p!==id):[...now,id]);}
  clearPeople(){const ow=this.ownerColumn;this.personFilter="";return ow?this.setQuickRule(ow.key,[]):false;}
  // Show: All records / My records / Due soon / Recently updated (as before), now kept as rules.
  get quickShow(){
    if(this.quickFilter!=="all")return this.quickFilter;
    const f=this.viewFilter, top=this.quickEditable?(f?.rules||[]):[], ow=this.ownerColumn, due=this.dueColumn();
    if(ow&&top.some((r)=>r.key===ow.key&&r.cmp==="in"&&r.values?.length===1&&r.values[0]==="@me"))return "mine";
    if(due&&top.some((r)=>BoardModel.isDueRule(r,due.key)))return "due";
    return "all";
  }
  // The note a quick choice left for the person (shown once as a toast), then forgotten.
  takeQuickNotice(){const n=this.quickNotice||"";this.quickNotice="";return n;}
  setQuickShow(value){
    if(!this.quickEditable)return false;
    this.quickNotice="";
    const ow=this.ownerColumn, due=this.dueColumn(), f=this.viewFilter;
    let rules=(f?.rules||[]).filter((r)=>!(ow&&r.key===ow.key&&r.cmp==="in"&&r.values?.length===1&&r.values[0]==="@me")&&!(due&&BoardModel.isDueRule(r,due.key)));
    this.quickFilter="all";
    // A Person selection already on that column (e.g. Alice, Bob) is never dropped silently (review 12 minor 4): Me is added to it
    // (any of them), and quickNotice says so; clearing that column's selection then shows only your records.
    if(value==="mine"&&ow){const i=rules.findIndex((r)=>r.key===ow.key&&r.cmp==="in"),r={key:ow.key,cmp:"in",values:["@me"]};rules=[...rules];
      if(i>=0&&(rules[i].values||[]).some((v)=>v!=="@me")){rules[i]={...rules[i],values:[...new Set([...(rules[i].values||[]),"@me"])]};this.quickNotice=`Me was added to the ${ow.label||"People"} selection, which already chose other people, so their records stay too. Clear that selection to see only yours.`;}
      else if(i>=0)rules[i]=r;else rules.push(r);}
    else if(value==="due"&&due)rules=[...rules,{key:due.key,cmp:"datePreset",values:["nextDays","7"]}];
    else if(value==="recent")this.quickFilter="recent";
    this.setViewFilter(BoardModel.filterNode(f?.op,rules,f?.groups));return true;
  }
  // Clear all: every condition (a saved view's own too: Revert brings them back); the search text stays.
  clearAllFilters(){this.setViewFilter(null);this.quickFilter="all";this.status="All";this.personFilter="";this.columnFilter=null;}
  // The column header's Filter…: that column's condition in the same filter. It replaces the column's first top-level
  // condition; under a top-level OR the whole OR becomes a group beside it, so nothing is lost. Returns "" or why it can't.
  columnRule(key){const f=this.viewFilter;if(!f||!this.quickEditable)return null;return (f.rules||[]).find((r)=>r.key===key)||null;}
  setColumnRule(key,rule){
    const f=this.viewFilter;let next;
    if(!f)next=rule?{op:"and",rules:[rule]}:null;
    else if(this.quickEditable){const rules=[...(f.rules||[])],i=rules.findIndex((r)=>r.key===key);if(rule){if(i>=0)rules[i]=rule;else rules.push(rule);}else if(i>=0)rules.splice(i,1);next=BoardModel.filterNode("and",rules,f.groups);}
    else next=rule?{op:"and",rules:[rule],groups:[f]}:f;
    const error=BoardModel.filterLimitError(next);if(error)return error;
    // An older column filter too long to be a condition (kept as its own setting by liftLegacy) is never replaced silently.
    if(this.columnFilter?.key===key&&BoardModel.filterLimitError({op:"and",rules:[BoardModel.ruleFromColumnFilter(this.columnFilter)].filter(Boolean)}))return "This view has a saved filter on this column that is too long to edit here. Use Clear filters first if you want to replace it.";
    if(this.columnFilter?.key===key)this.columnFilter=null;
    this.setViewFilter(next);return "";
  }
  // A column is filtered when any condition names it (the header's filter mark and the column menu's "Active").
  isColumnFiltered(key){return this.columnFilter?.key===key||BoardModel.filterRules(this.liveViewFilter).some((r)=>r.key===key);}
  // Drag-to-reorder: only columns[] order changes; the primary column always stays first.
  moveColumnTo(key,targetKey,position="before"){
    if(this.activeView){const order=this.orderedColumns.map((c)=>c.key),from=order.indexOf(key),target=order.indexOf(targetKey);if(key==="serial"||from<0||target<0||key===targetKey)return false;let to=target+(position==="after"?1:0);if(from<to)to-=1;to=Math.max(1,to);if(to===from)return false;order.splice(to,0,...order.splice(from,1));this.viewOrder=order;return true;}
    const cols=this.board.columns, from=cols.findIndex((c)=>c.key===key), target=cols.findIndex((c)=>c.key===targetKey);
    if(key==="serial"||from<0||target<0||key===targetKey)return false;
    let to=target+(position==="after"?1:0); if(from<to)to-=1; to=Math.max(1,to); if(to===from)return false;
    this.snapshot("Column reorder undone"); const [column]=cols.splice(from,1); cols.splice(to,0,column); this.save({op:"updateColumns",boardId:this.board.id,columnKey:key}); return true;
  }
  setColumnVisible(key,visible){if(key==="serial"&&!visible)return false;
    // In a view only that view changes (until "Save to this view"); in Main Table the board's column, for everyone.
    if(this.activeView){if(!this.board.columns.some((c)=>c.key===key))return false;const hidden=new Set(this.viewHidden||[]);if(visible)hidden.delete(key);else hidden.add(key);this.viewHidden=[...hidden];return true;}const column=this.board.columns.find((c)=>c.key===key);if(!column)return false;this.updateColumnConfig({[key]:{visible:Boolean(visible)}});return true;}


}
window.BoardModel = BoardModel;

