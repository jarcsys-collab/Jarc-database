// Resource API storage adapter (Stage 11) — DEVELOPMENT / PRE-AUTH, opt-in with ?storage=resource.
//
//   BoardModel → StorageService → ResourceApiAdapter → fetch → Express /api/v1 resources → MongoDB (jarc_database)
//
// The model keeps working on its familiar in-memory shape (workspaces → boards → records). This adapter translates:
//   - on load: workspace list, then board summaries per workspace, then records page by page for the open board only
//     (other boards load when opened). Server IDs are used as-is; MongoDB never reaches the browser.
//   - on save: it compares the model's state with what it last loaded from or saved to the server, and sends only
//     the differences as resource requests (create/update/delete workspace, board, records; schema changes through
//     the dedicated column and group endpoints; batches for many records). Every update carries the expected
//     version; a 409 loads the latest server copy instead of overwriting someone else's change.
//   - after a save it returns a "reconcile" to the model: the server IDs that replaced temporary ones, and after a
//     conflict the latest server data.
// Per-user state (selection, settings, profile, inbox, recents, favourites, last view, local contacts) stays in this
// browser under its own key, separate from local mode's data. Nothing is copied from local mode to the server.
// Requires ApiAdapter, LocalAsyncAdapter and StorageError (StorageService.js), used only at run time.

// What the server reported back, applied by the model to its visible state, last saved state and undo history.
class ResourceReconcile {
  constructor() { this.ids = new Map(); this.ops = []; this.merges = []; this.created = []; }
  // created: [{ boardId, row }] new records a save stored before it failed (BoardModel.rollback adds them to the board).
  get empty() { return !this.ids.size && !this.ops.length && !this.merges.length; }
  mapId(from, to) { if (String(from) !== String(to)) this.ids.set(String(from), to); }
  id(value) { return value === null || value === undefined ? value : this.ids.has(String(value)) ? this.ids.get(String(value)) : value; }
  // state: { data: { workspaces }, user } in the model's storage shape, changed in place.
  applyTo(state, { idsOnly = false } = {}) {
    const workspaces = state.data?.workspaces || [];
    for (const workspace of workspaces) {
      workspace.id = this.id(workspace.id);
      for (const board of workspace.boards || []) {
        board.id = this.id(board.id);
        for (const record of board.records || []) record.id = this.id(record.id);
        for (const view of board.savedViews || []) view.id = this.id(view.id);
      }
    }
    const user = state.user;
    if (user) {
      user.currentWorkspaceId = this.id(user.currentWorkspaceId);
      user.currentBoardId = this.id(user.currentBoardId);
      for (const item of [...(user.recentBoards || []), ...(user.notifications || [])]) { item.boardId = this.id(item.boardId); item.workspaceId = this.id(item.workspaceId); }
      for (const item of user.recentRecords || []) { item.id = this.id(item.id); item.boardId = this.id(item.boardId); item.workspaceId = this.id(item.workspaceId); }
    }
    if (!idsOnly) for (const op of this.ops) op(workspaces);
    for (const op of this.merges) op(workspaces); // also into the undo history (see mergeCells)
  }
  static board(workspaces, id) { return workspaces.flatMap((w) => w.boards || []).find((b) => String(b.id) === String(id)); }
  replaceRecord(boardId, row) { this.ops.push((ws) => { const b = ResourceReconcile.board(ws, boardId); const i = b ? b.records.findIndex((r) => String(r.id) === String(row.id)) : -1; if (i >= 0) b.records[i] = resourceClone(row); else if (b) b.records.unshift(resourceClone(row)); }); }
  // Cells the server changed on a record this save updated, without being asked to (a column conversion rewrote them; the
  // server accepted the save because nothing else changed — conversion/record-version.js): [{ key, from, to }], from = the
  // server copy this browser had. A cell is replaced only where the state still holds `from` (never an edit made here
  // meanwhile), in every copy including the undo history, so a later save or undo doesn't send the old value back.
  mergeCells(boardId, id, cells) {
    this.merges.push((ws) => {
      const row = ResourceReconcile.board(ws, boardId)?.records?.find((r) => String(r.id) === String(id));
      if (!row) return;
      for (const { key, from, to } of cells) if (resourceSame(row[key], from)) { if (to === undefined) delete row[key]; else row[key] = resourceClone(to); }
    });
  }
  removeRecord(boardId, id) { this.ops.push((ws) => { const b = ResourceReconcile.board(ws, boardId); if (b) b.records = b.records.filter((r) => String(r.id) !== String(id)); }); }
  replaceBoardRecords(boardId, rows) { this.ops.push((ws) => { const b = ResourceReconcile.board(ws, boardId); if (b) b.records = resourceClone(rows); }); }
  replaceBoard(boardId, fields) { this.ops.push((ws) => { const b = ResourceReconcile.board(ws, boardId); if (b) Object.assign(b, resourceClone(fields)); }); }
  // Column / group changes a failed save already made on the server (steps from schemaCall; `columns`: the server's columns
  // now). Only those are applied: a deleted column goes, a new one is added if missing, a converted / re-optioned column takes
  // the server's type and options (its label and other settings stay as they are), a deleted group goes and its rows show the
  // group they were moved to. Nothing else of the board (name, views, other columns, rows, cell edits) is touched.
  keepSchema(boardId, steps, columns, columnState) {
    this.ops.push((ws) => {
      const b = ResourceReconcile.board(ws, boardId); if (!b) return;
      const server = new Map(columns.map((c) => [c.key, c])), order = columns.map((c) => c.key);
      b.columns ||= [];
      for (const step of steps) {
        if (step.del) b.columns = b.columns.filter((c) => c.key !== step.del);
        else if (step.col && server.has(step.col)) {
          const c = b.columns.find((x) => x.key === step.col), from = server.get(step.col);
          // Only where the column still has what the server had before this step (the last saved state) or already the server's
          // values: a newer type / options / colours edit made meanwhile (the failed state Retry saves) is left as it is.
          if (c && (!step.before || ResourceReconcile.sameColumnShape(c, step.before) || ResourceReconcile.sameColumnShape(c, from))) for (const f of ["type", "multiple", "options", "colors"]) { if (from[f] === undefined) delete c[f]; else c[f] = resourceClone(from[f]); }
        } else if (step.add && server.has(step.add) && !b.columns.some((c) => c.key === step.add)) {
          let at = b.columns.length;
          for (let j = order.indexOf(step.add) - 1; j >= 0; j--) { const k = b.columns.findIndex((c) => c.key === order[j]); if (k >= 0) { at = k + 1; break; } }
          b.columns.splice(at, 0, resourceClone(server.get(step.add)));
        } else if (step.group) {
          b.groups = (b.groups || []).filter((g) => g !== step.group);
          const groupKey = ResourceApiAdapter.groupKey(b.columns);
          for (const r of b.records || []) {
            if (r["@group"] === step.group) r["@group"] = step.moveTo;
            if (groupKey && r[groupKey] === step.group) r[groupKey] = step.moveTo;
          }
        }
      }
      if (columnState !== undefined) b.columnState = resourceClone(columnState);
    });
  }
  // Type, list mode, options and colours compared as the model keeps them (BoardModel.normalizeBoards: options default to []).
  static sameColumnShape(a, b) {
    const shape = (c) => ({ type: c?.type ?? null, multiple: Boolean(c?.multiple), options: c?.options || [], colors: (Array.isArray(c?.colors) ? c.colors.some(Boolean) : c?.colors && Object.keys(c.colors).length) ? c.colors : null });
    return resourceSame(shape(a), shape(b));
  }
  removeBoard(boardId) { this.ops.push((ws) => { for (const w of ws) w.boards = (w.boards || []).filter((b) => String(b.id) !== String(boardId)); }); }
  replaceWorkspace(id, fields) { this.ops.push((ws) => { const w = ws.find((x) => String(x.id) === String(id)); if (w) Object.assign(w, resourceClone(fields)); }); }
  removeWorkspace(id) { this.ops.push((ws) => { const i = ws.findIndex((x) => String(x.id) === String(id)); if (i >= 0) ws.splice(i, 1); }); }
  addWorkspace(workspace) { this.ops.push((ws) => { if (!ws.some((x) => String(x.id) === String(workspace.id))) ws.push(resourceClone(workspace)); }); }
  addBoard(workspaceId, board) { this.ops.push((ws) => { const w = ws.find((x) => String(x.id) === String(workspaceId)); if (w && !ResourceReconcile.board(ws, board.id)) (w.boards ||= []).push(resourceClone(board)); }); }
  addGroup(boardId, name) { this.ops.push((ws) => { const b = ResourceReconcile.board(ws, boardId); if (b && !b.groups.includes(name)) b.groups.push(name); }); }
}

const resourceClone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const resourceSorted = (value) => (Array.isArray(value) ? value.map(resourceSorted) : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map((k) => [k, resourceSorted(value[k])])) : value);
const resourceSame = (a, b) => JSON.stringify(resourceSorted(a)) === JSON.stringify(resourceSorted(b));
const byPosition = (a, b) => a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

// New positions for items whose order changed: the longest run already in order keeps its positions; the others
// get positions between their neighbours (or everything is renumbered when there is no room left).
function resourcePositions(ids, positionOf) {
  const known = ids.map(positionOf);
  const tails = [], tailIndex = [], previous = new Array(ids.length).fill(-1);
  known.forEach((p, i) => {
    if (typeof p !== "number") return;
    let lo = 0, hi = tails.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (tails[mid] < p) lo = mid + 1; else hi = mid; }
    tails[lo] = p; tailIndex[lo] = i; previous[i] = lo > 0 ? tailIndex[lo - 1] : -1;
  });
  const keep = new Set();
  for (let k = tailIndex[tails.length - 1]; k !== undefined && k >= 0; k = previous[k]) keep.add(k);
  const result = new Map();
  for (let i = 0; i < ids.length; i += 1) {
    if (keep.has(i)) continue;
    const before = i > 0 ? (result.has(ids[i - 1]) ? result.get(ids[i - 1]) : known[i - 1]) : undefined;
    let after;
    for (let j = i + 1; j < ids.length; j += 1) if (keep.has(j)) { after = known[j]; break; }
    if (before !== undefined && after !== undefined && !(after - before > 1e-6)) return new Map(ids.map((id, n) => [id, (n + 1) * 1000]));
    result.set(ids[i], before === undefined ? (after === undefined ? 1000 : after - 1000) : after === undefined ? before + 1000 : (before + after) / 2);
  }
  return result;
}

// A Map that reports which board each change belongs to (records: their boardId; boards: their id), so the saved copy of
// a board in this browser (BoardCache) is rewritten whenever the adapter's server copy of it changes, however it changed.
class ResourceTrackedMap extends Map {
  // onAdd / onRemove (optional): a key that wasn't here is added / a key that was here is removed.
  constructor(boardOf, onChange, onAdd = null, onRemove = null) { super(); this.boardOf = boardOf; this.onChange = onChange; this.onAdd = onAdd; this.onRemove = onRemove; }
  set(key, value) { const old = super.get(key); if (old) this.onChange(this.boardOf(old)); if (value) this.onChange(this.boardOf(value)); if (!super.has(key)) this.onAdd?.(key); return super.set(key, value); }
  delete(key) { const old = super.get(key); if (old) this.onChange(this.boardOf(old)); if (super.has(key)) this.onRemove?.(key); return super.delete(key); }
}

class ResourceApiAdapter {
  static PAGE_SIZE = 200;          // records per request (a large board's pages, filtered pages)
  static FULL_PAGE_SIZE = 1000;    // records per request while a board is read completely: few round trips (server maximum 1000)
  static FULL_LOAD_LIMIT = 2000;   // a board up to this size is loaded completely; larger boards load in steps
  // Memory bounds: past either, the least recently opened boards' records are let go of (they load again when opened).
  static MEMORY_RECORD_LIMIT = 30000;
  static MEMORY_BOARD_LIMIT = 20;
  static CACHE_FLUSH_MS = 1500;    // a board's saved copy is rewritten this long after its last change
  static BATCH_LIMIT = 5000;       // records per batch request (the server's limit)
  static MOVE_LIMIT = 500;         // records per server-side move (POST /boards/:id/records/move, services/record-move.js)
  static USER_KEY = "jarc-resource-user";
  static USER_FIELDS = Object.freeze(["currentWorkspaceId", "currentBoardId", "currentView", "screen", "settings", "profile", "notifications", "recentBoards", "recentRecords", "recentCommands", "feedSeenAt", "collapsedGroups"]);
  static COLUMN_FIELDS = Object.freeze(["key", "label", "type", "required", "visible", "defaultValue", "options", "width", "connection", "colors", "multiple", "description", "link", "mirror"]);
  // Column display settings (G3 / D12) are sent only to a server whose /features says columnSettings: true (it accepts and
  // keeps them). Against an older server the field is never sent, and the panel that edits it is not shown.
  static OPTION_TYPES = Object.freeze(["status", "dropdown", "priority"]);
  static FALLBACK_OPTIONS = Object.freeze({ status: ["New", "In Progress", "Waiting", "Completed", "Cancelled", "Review", "Defective", "Clear"], priority: ["Low", "Medium", "High", "Critical"] });
  // Deleting shared data is only expected from these operations. Anything else that would delete server data (for
  // example a stale or partly loaded copy) is refused instead of sent.
  // Changes that only touch this person's own state (screen, views, settings, profile, favourites, recents, local
  // contacts). They are kept in this browser (saveUserState) and never write shared data.
  static USER_ONLY_OPS = Object.freeze(["updateUserState", "updateMembers"]);
  static DELETE_OPS = Object.freeze({ records: ["deleteRecords", "moveRecord", "replaceAll"], boards: ["deleteBoard", "replaceAll"], workspaces: ["deleteWorkspace", "replaceAll"] });

  constructor({ baseUrl = "/api/v1", timeoutMs, fetch, device } = {}) {
    this.mode = "resource";
    this.http = new ApiAdapter({ baseUrl, timeoutMs, fetch, device });
    this.device = this.http.device;
    this.keys = this.device.keys;
    this.reset();
  }
  // Entra sign-in: the session's CSRF token for changes (see ApiAdapter.useCsrfToken), and per-account keys so
  // people sharing a computer never see each other's JARC preferences or selection.
  useCsrfToken(token) { this.http.useCsrfToken(token); }
  setAccount(userId) { this.accountKey = userId ? String(userId) : null; }
  get userKey() { return this.accountKey ? `${ResourceApiAdapter.USER_KEY}:${this.accountKey}` : ResourceApiAdapter.USER_KEY; }

  get timeoutMs() { return this.http.timeoutMs; }
  set timeoutMs(value) { this.http.timeoutMs = value; }
  reset() {
    const changed = (boardId) => this.markDirty(boardId);
    // recordAddedAt: when each record reached the board as the model shows it (recordSeq, counting up; 0 = written by this tab's
    // own save; Infinity = loaded here but not handed to the board yet, see storeLoaded / noteShown). A save compares its state
    // only with the records the board had when that state was taken (recordMark, syncRecords).
    this.recordSeq ||= 0; this.recordAddedAt = new Map();
    // vanishedIds: records the board showed that a re-read found gone (deleted / moved by someone else): never created again.
    this.vanishedIds = new Map();
    // deletedHere: records this tab's own saves deleted (completed). Kept apart from vanishedIds on purpose: an undo of a delete
    // must still bring the record back. Their live update ("record.deleted", sent to this tab too) finds them gone: that is this
    // tab's own change coming back, not someone else's, so it neither changes the board nor clears undo (commitRemote). A search
    // result read before the delete is never shown again (adoptLocatedRecord).
    this.deletedHere = new Set();
    this.owedReads = new Map(); // board → re-read guard still owed after a failed one (rereadOwed)
    // staleLoaded: records only loaded here (not shown) that a re-read didn't read again: possibly older than the server's copy
    // (its column change rewrote them). Read again before a page shows them (currentLoaded) or replaced by a newer page.
    this.staleLoaded = new Map();
    this.workspaces = new Map(); this.boards = new ResourceTrackedMap((b) => b.id, changed);
    this.records = new ResourceTrackedMap((r) => r.boardId, changed, (id) => this.recordAddedAt.set(String(id), ++this.recordSeq), (id) => { this.recordAddedAt.delete(String(id)); this.staleLoaded.delete(String(id)); });
    this.aliases = new Map();
    this.dirty = new Set();
    // PE-1: new records whose create was sent but never answered (temporary ID → board): the server may have created them, so no
    // later save (Retry) sends them again; the board lets go of them and shows the server's copy once it's read again.
    this.uncertainIds = new Map();
    // A board this tab created whose first records (a duplicate's rows, under its source's IDs) aren't all stored yet: board → row IDs.
    // Retry still has to create them; they are not half of a move (unsendable).
    this.boardSeeds = new Map();
  }
  // Taken with a save's state (StorageService.commit): records added after it were never in that state.
  recordMark() { return this.recordSeq || 0; }
  // A record a save wrote itself (created, moved here: seq 0) or read again (refreshBoardRecords: its earlier seq) is never "new".
  keepRecordKnown(id, seq = 0) { if (this.records.has(String(id))) this.recordAddedAt.set(String(id), seq); }
  // A record a load brings (a page, a server view's page, a saved copy): kept here, but not yet on the board, so no save counts it
  // until the board has it (noteShown). A record already here keeps its place. A record the board already shows is NOT replaced:
  // the board keeps its copy (BoardModel.mergeLoadedRecords skips known rows), and a newer version here with the board's older
  // values would let the next save send those older values with the newer version, silently undoing a colleague's edit. The
  // newer copy comes with the live update, or a save of that record is refused as a conflict and shows it.
  storeLoaded(r) {
    const had = this.records.has(r.id);
    if (had && this.recordAddedAt.get(String(r.id)) !== Infinity) return;
    // A copy here at the same or a newer version than this one (a page answered before a later read) is kept as it is; at the same
    // version it is current, so it no longer needs reading again (staleLoaded).
    const kept = had ? Number(this.records.get(r.id).version) : NaN;
    if (kept === Number(r.version)) this.staleLoaded.delete(String(r.id));
    if (kept >= Number(r.version)) return;
    this.records.set(r.id, this.recordFrom(r));
    this.staleLoaded.delete(String(r.id));
    if (!had) this.recordAddedAt.set(String(r.id), Infinity);
  }
  // rows: model rows a page read earlier, about to be shown (BoardModel.completeServerView). Those only loaded here that a re-read
  // left at an older version since (staleLoaded) are read again by ID first: the board then shows the current copies, and a later
  // save sends their current versions. A record no longer on the board on the server is left out. If the read fails, the rows are
  // returned as they were (a save of one is then refused as a conflict, which shows the latest copy).
  async currentLoaded(boardId, rows) {
    const board = this.boards.get(this.resolve(boardId));
    const stale = board ? rows.map((r) => String(r.id)).filter((id) => this.staleLoaded.get(id) === board.id && this.recordAddedAt.get(id) === Infinity) : [];
    if (!stale.length) return rows;
    const found = new Set();
    try {
      for (let i = 0; i < stale.length; i += 100) {
        const page = await this.background(`/boards/${board.id}/records?ids=${stale.slice(i, i + 100).join(",")}&limit=100`);
        for (const r of page.items) { this.storeLoaded(r); found.add(String(r.id)); }
      }
    } catch { return rows; }
    const asked = new Set(stale);
    for (const id of asked) if (!found.has(id) && this.recordAddedAt.get(id) === Infinity) this.records.delete(id);
    return rows.filter((r) => !asked.has(String(r.id)) || found.has(String(r.id))).map((r) => (found.has(String(r.id)) && this.records.has(String(r.id)) ? this.modelRow(this.records.get(String(r.id)), board) : r));
  }
  // Two copies of a record are the same apart from what this tab's own column / group change rewrote on the server
  // (guard.keys: column keys; guard.groups: the group). Version and timestamps are not compared.
  static sameRecordExcept(a, b, guard) {
    const keys = new Set([...Object.keys(a.values || {}), ...Object.keys(b.values || {})]);
    for (const k of keys) if (!guard.keys.has(k) && !resourceSame(a.values?.[k], b.values?.[k])) return false;
    return a.archived === b.archived && a.pinned === b.pinned && a.position === b.position && (guard.groups || (a.groupId ?? null) === (b.groupId ?? null));
  }
  // The board now shows these records (BoardModel.mergeLoadedRecords, or a reconcile sent to it): saves from now on count them.
  noteShown(ids) { for (const id of ids || []) if (this.recordAddedAt.get(String(id)) === Infinity) this.recordAddedAt.set(String(id), ++this.recordSeq); }

  // ---- Saved copies of boards in this browser (BoardCache; null = none). Only the adapter's copy is ever saved: what the
  // server confirmed, never an edit still being saved or one that failed.
  useCache(cache) { this.cache = cache || null; }
  markDirty(boardId) {
    if (!this.cache || boardId === undefined || boardId === null) return;
    this.dirty.add(String(boardId));
    if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flushCache(), ResourceApiAdapter.CACHE_FLUSH_MS);
  }
  async flushCache() {
    this.flushTimer = null;
    const cache = this.cache, ids = [...this.dirty];
    this.dirty.clear();
    if (!cache) return;
    for (const id of ids) {
      const b = this.boards.get(id);
      // Gone (deleted, moved out of reach): its copy goes. Partly loaded: never kept. Not loaded, loading, or showing the
      // saved copy itself: left as it is.
      if (!b || b.load.state === "partial") { await cache.remove(id); continue; }
      if (b.load.state !== "full") continue;
      const records = this.boardRecords(id);
      if (records.length > ResourceApiAdapter.FULL_LOAD_LIMIT) { await cache.remove(id); continue; }
      await cache.write(id, { boardVersion: b.version, records });
    }
  }
  // After the board list is loaded: copies of boards this person no longer sees are deleted (access is never taken from them).
  async retainCachedBoards() { if (this.cache) await this.cache.retainOnly?.([...this.boards.keys()]); }

  // ---- Memory bounds (least recently opened first; never the open board).
  touchBoard(boardId) { const b = this.boards.get(String(this.resolve(boardId))); if (b) b.load.usedAt = Date.now(); }
  evictionCandidates(keep) {
    const loaded = [...this.boards.values()].filter((b) => ["full", "partial", "cached"].includes(b.load.state));
    let records = this.records.size, boards = loaded.length;
    const out = [];
    for (const b of loaded.filter((x) => String(x.id) !== String(this.resolve(keep))).sort((x, y) => (x.load.usedAt || 0) - (y.load.usedAt || 0))) {
      if (records <= ResourceApiAdapter.MEMORY_RECORD_LIMIT && boards <= ResourceApiAdapter.MEMORY_BOARD_LIMIT) break;
      out.push(b.id); records -= this.boardRecords(b.id).length; boards -= 1;
    }
    return out;
  }
  // Lets go of a board's records here (its saved copy in this browser stays); it loads again when opened.
  forgetRecords(boardId) {
    for (const r of this.boardRecords(boardId)) this.records.delete(r.id);
    const b = this.boards.get(boardId);
    if (b) b.load = { state: "none", cursor: null, activity: [], recordActivity: {} };
  }

  // Per-device values stay in this browser.
  read(areaName, key) { return this.device.read(areaName, key); }
  write(areaName, key, value) { this.device.write(areaName, key, value); }
  remove(areaName, key) { this.device.remove(areaName, key); }
  keyFor(group, name) {
    const key = this.device.keyFor(group, name);
    return this.accountKey && group === "preferences" ? `${key}:${this.accountKey}` : key;
  }
  // The recovery screen's download/clear actions apply to browser storage only; server data is never cleared here.
  readRawAppState() { return null; }
  clearAppState() { throw new StorageError(StorageError.CODES.FORBIDDEN, "Server data can't be cleared from this screen."); }
  async readAppState() { throw new Error("ResourceApiAdapter loads through loadResourceState()."); }
  async writeAppState() { throw new Error("ResourceApiAdapter saves through commitState()."); }

  // One request. Failures are StorageErrors (safe messages); `context` tells conflict recovery what to reload.
  // MINOR-4: while an AUTOMATIC save retry is committed (commitState, change.auto), its requests are marked background: the server
  // still authenticates them (and refuses them once the session has expired) but doesn't count them as activity.
  async request(method, path, body, context = null) {
    try { const out = await this.http.request(method, path, body === undefined ? undefined : JSON.stringify(body), this.autoCommit ? { background: true } : undefined); if (method !== "GET" && this.syncWrites != null) this.syncWrites += 1; return out; }
    catch (error) { if (context && error && typeof error === "object") error.context = context; throw error; }
  }
  // A write that may carry column display settings (G3). After a rollback to a release without them, a page loaded before
  // still sends `settings`, which that release refuses (400, nothing written). Then /features is asked again: if the server
  // no longer has the capability, the same write is sent once more without them (the stored settings stay on the server).
  async columnsRequest(method, path, body, context = null) {
    try { return await this.request(method, path, body, context); }
    catch (error) {
      if (this.columnSettings !== true || error?.code !== StorageError.CODES.VALIDATION_ERROR || !ResourceApiAdapter.carriesSettings(body)) throw error;
      try { await this.features(); } catch { throw error; }
      if (this.columnSettings === true) throw error;
      return this.request(method, path, ResourceApiAdapter.withoutSettings(body), context);
    }
  }
  static carriesSettings(body) { return Boolean(body && ((Array.isArray(body.columns) && body.columns.some((c) => c && Object.hasOwn(c, "settings"))) || (body.column && Object.hasOwn(body.column, "settings")))); }
  static withoutSettings(body) {
    const strip = (c) => { if (!c || typeof c !== "object") return c; const { settings, ...rest } = c; return rest; };
    return { ...body, ...(Array.isArray(body.columns) ? { columns: body.columns.map(strip) } : {}), ...(body.column ? { column: strip(body.column) } : {}) };
  }
  // PE-2: the connectivity check (GET /api/v1/health/ready, see ApiAdapter.ping).
  ping() { return this.http.ping(); }
  // PE-1: before anything is tried again after an unconfirmed save, the server is reached and the board read again the way a live
  // update reads it (fetchRemote → commitRemote): the copy here and the returned { reconcile, summary } get the server's current
  // board and records, which the model takes with applyRemote. Call it only while no save is running (an answer read then could
  // predate it). Resolves null when there is no board to read. Rejects while the server can't be reached.
  // A new workspace or board that may have been created: the workspace lists are read again (they bring it if it exists).
  async recheck(pending) {
    await this.ping();
    const events = [], id = pending?.boardId != null ? String(this.resolve(pending.boardId)) : null;
    if (pending?.op === "createWorkspace" || pending?.op === "createBoard") events.push({ action: "workspace.updated", boardId: null, workspaceId: pending.workspaceId != null ? String(this.resolve(pending.workspaceId)) : null });
    if (id && this.boards.has(id)) events.push({ action: "board.updated", boardId: id, workspaceId: null });
    if (!events.length) return null;
    return this.commitRemote(await this.fetchRemote(events));
  }
  // The app's own refreshes (feed, people, live updates): authenticated as usual, but not counted as activity.
  background(path, { signal = null } = {}) { return this.http.request("GET", path, undefined, signal ? { background: true, signal } : { background: true }); }
  // Fabric Data (FabricExplorer, All records): a GET like request("GET", path) that a newer page load can cancel through its
  // signal (the HTTP request itself is aborted, and the promise rejects with AbortError).
  fabricGet(path, { signal = null } = {}) { return this.http.request("GET", path, undefined, { background: Boolean(this.autoCommit), signal }); }
  noteBoardCount(boardId, count) { const board = this.boards.get(boardId); if (board) board.recordCount = count; }
  resolve(id) { return id === null || id === undefined ? id : this.aliases.has(String(id)) ? this.aliases.get(String(id)) : id; }
  alias(from, to, reconcile) { if (String(from) === String(to)) return; this.aliases.set(String(from), to); reconcile.mapId(from, to); }

  // ---- Server documents → adapter copy ------------------------------------------------------------------------
  workspaceFrom(w) { return { id: w.id, name: w.name, description: w.description, icon: w.icon, color: w.color, archived: w.archived, position: w.position, version: w.version, createdAt: w.createdAt, ...(w.role ? { role: w.role } : {}) }; }
  boardFrom(b, previous = this.boards.get(b.id)) {
    return {
      id: b.id, publicId: b.publicId ?? previous?.publicId ?? null, workspaceId: b.workspaceId, name: b.name, description: b.description, icon: b.icon, archived: b.archived, position: b.position,
      manualOrder: b.manualOrder, nextItemNumber: b.nextItemNumber, columns: resourceClone(b.columns), groups: resourceClone(b.groups),
      savedViews: resourceClone(b.savedViews), version: b.version, createdAt: b.createdAt, updatedAt: b.updatedAt,
      source: b.source ? resourceClone(b.source) : null,
      // Column conversion state (G4): which columns the server is converting (read-only meanwhile). Absent on most boards.
      columnState: b.columnState ? resourceClone(b.columnState) : null,
      recordCount: b.recordCount ?? previous?.recordCount ?? 0,
      load: previous?.load || { state: "none", cursor: null, activity: [], recordActivity: {} }
    };
  }
  recordFrom(r) { return { id: r.id, boardId: r.boardId, values: resourceClone(r.values), groupId: r.groupId ?? null, position: r.position, archived: r.archived, pinned: r.pinned, version: r.version, createdAt: r.createdAt, updatedAt: r.updatedAt }; }
  boardRecords(boardId) { return [...this.records.values()].filter((r) => r.boardId === boardId).sort(byPosition); }

  // ---- Adapter copy → the model's in-memory shape --------------------------------------------------------------
  static groupKey(columns) { return columns.find((c) => c.type === "group")?.key; }
  modelRow(record, board) {
    const row = { id: record.id, ...resourceClone(record.values) };
    const groupKey = ResourceApiAdapter.groupKey(board.columns);
    const groupName = board.groups.find((g) => g.id === record.groupId)?.name ?? "";
    if (groupKey) row[groupKey] = groupName;
    row["@group"] = groupName; // the record's group even without a group column (BoardModel.groupField)
    return { ...row, archived: record.archived, pinned: record.pinned, createdAt: record.createdAt, updatedAt: record.updatedAt, activity: resourceClone(board.load.recordActivity[record.id] || []) };
  }
  modelBoardFields(b) {
    // nextItemNumber is not shared: the model derives it from the board's "New item N" names when it loads.
    return { publicId: b.publicId ?? null, source: b.source ? resourceClone(b.source) : null, columnState: b.columnState ? resourceClone(b.columnState) : null, name: b.name, description: b.description, icon: b.icon, archived: b.archived, manualOrder: b.manualOrder, columns: resourceClone(b.columns), groups: b.groups.map((g) => g.name), groupMeta: Object.fromEntries(b.groups.map((g) => [g.name, { color: g.color || "", archived: Boolean(g.archived) }])), savedViews: b.savedViews.map((v) => ({ ...resourceClone(v.state), id: v.id, name: v.name, ...(v.personal ? { personal: true } : {}), ...(v.createdBy ? { createdBy: v.createdBy } : {}) })), createdAt: b.createdAt, updatedAt: b.updatedAt, recordCount: b.recordCount };
  }
  modelBoard(b, pref = {}) {
    return { id: b.id, ...this.modelBoardFields(b), records: this.boardRecords(b.id).map((r) => this.modelRow(r, b)), activity: resourceClone(b.load.activity), favorite: Boolean(pref.favorite), ...(pref.lastView ? { lastView: pref.lastView } : {}), openCount: pref.openCount || 0 };
  }
  modelWorkspaces(prefs = {}) {
    return [...this.workspaces.values()].sort(byPosition).map((w) => ({
      id: w.id, name: w.name, description: w.description, icon: w.icon, color: w.color, archived: w.archived, createdAt: w.createdAt, ...(w.role ? { role: w.role } : {}),
      boards: [...this.boards.values()].filter((b) => b.workspaceId === w.id).sort(byPosition).map((b) => this.modelBoard(b, prefs[b.id]))
    }));
  }

  // ---- Per-user state (this browser only) ----------------------------------------------------------------------
  readUserState() {
    try { const raw = this.device.read("local", this.userKey); const value = raw ? JSON.parse(raw) : {}; return value && typeof value === "object" ? value : {}; }
    catch { return {}; }
  }
  saveUserState(user, data) {
    const r = (id) => this.resolve(id);
    const boardPrefs = {};
    for (const w of data.workspaces || []) for (const b of w.boards || []) {
      if (b.favorite || b.lastView || b.openCount) boardPrefs[r(b.id)] = { favorite: Boolean(b.favorite), lastView: b.lastView, openCount: b.openCount || 0 };
    }
    const state = { ...user, currentWorkspaceId: r(user.currentWorkspaceId), currentBoardId: r(user.currentBoardId), members: data.members, boardPrefs };
    state.recentBoards = (user.recentBoards || []).map((x) => ({ ...x, boardId: r(x.boardId), workspaceId: r(x.workspaceId) }));
    state.recentRecords = (user.recentRecords || []).map((x) => ({ ...x, id: r(x.id), boardId: r(x.boardId), workspaceId: r(x.workspaceId) }));
    try { this.device.write("local", this.userKey, JSON.stringify(state)); } catch { /* per-user only; never blocks a shared save */ }
  }

  // ---- Load ----------------------------------------------------------------------------------------------------
  // Workspaces, then each workspace's board summaries (with record counts). Records are not awaited here: the model
  // loads the open board's records after the app is shown (BoardModel.init), so a large board never delays startup.
  async loadResourceState() {
    this.reset();
    const stored = this.readUserState();
    try {
      const { items: workspaces } = await this.request("GET", "/workspaces");
      const lists = await Promise.all(workspaces.map((w) => this.request("GET", `/workspaces/${w.id}/boards`)));
      workspaces.forEach((w, i) => { this.workspaces.set(w.id, this.workspaceFrom(w)); for (const b of lists[i].items) this.boards.set(b.id, this.boardFrom(b)); });
    } catch (error) {
      if (!(error instanceof StorageError)) throw error;
      if (error.code === StorageError.CODES.OFFLINE || /took too long/.test(error.message)) throw error;
      throw new StorageError(error.code, "The JARC server couldn't load your workspaces. Try again in a moment.", error.cause);
    }
    const user = Object.fromEntries(ResourceApiAdapter.USER_FIELDS.filter((k) => stored[k] !== undefined).map((k) => [k, stored[k]]));
    const data = { workspaces: this.modelWorkspaces(stored.boardPrefs || {}) };
    // A new browser (or a selection deleted elsewhere) points at the first real workspace and board, never at the
    // local-mode defaults, which don't exist on the server.
    const workspace = data.workspaces.find((w) => w.id === user.currentWorkspaceId) || data.workspaces[0];
    if (workspace) {
      user.currentWorkspaceId = workspace.id;
      if (!workspace.boards.some((b) => b.id === user.currentBoardId)) user.currentBoardId = workspace.boards[0]?.id || "";
    }
    if (Array.isArray(stored.members)) data.members = stored.members;
    this.retainCachedBoards(); // in the background: never delays startup
    return { data, user };
  }
  // Records per request: a board read completely in few, large pages; a large board's first page small (the rest come as needed).
  pageSize(board) { return board && board.recordCount > ResourceApiAdapter.FULL_LOAD_LIMIT ? ResourceApiAdapter.PAGE_SIZE : ResourceApiAdapter.FULL_PAGE_SIZE; }

  // Records of one board, page by page (PAGE_SIZE), up to FULL_LOAD_LIMIT per call; `more` continues a large board.
  async fetchRecords(boardId, { more = false } = {}) {
    const board = this.boards.get(boardId);
    let cursor = more ? board.load.cursor : null;
    if (more && !cursor) return [];
    const ids = [];
    do {
      const query = `?limit=${more ? ResourceApiAdapter.PAGE_SIZE : this.pageSize(board)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
      const page = await this.request("GET", `/boards/${boardId}/records${query}`);
      this.noteRestricted(boardId, page);
      for (const r of page.items) { this.storeLoaded(r); ids.push(r.id); }
      cursor = page.nextCursor;
    } while (cursor && ids.length < (board.recordCount > ResourceApiAdapter.FULL_LOAD_LIMIT ? 1 : ResourceApiAdapter.FULL_LOAD_LIMIT)); // a large board: one page now, the rest as it's asked for
    board.load.state = cursor ? "partial" : "full";
    board.load.cursor = cursor || null;
    return ids;
  }
  // ---- People who can be assigned in a workspace (People columns): [{ id: "user:<id>", displayName, email, isYou }].
  // ---- Files columns. Metadata comes as JSON; file contents only from /attachments/:id/content on this origin (the
  // session cookie authorises them; there are no public links).
  // O-2: the server lists at most 20,000 files per board; `complete: false` marks a cut-off list (the array's `incomplete`).
  async loadAttachments(boardId) { const body=await this.background(`/boards/${encodeURIComponent(this.resolve(boardId))}/attachments`); const items=body.items; if(body.complete===false)items.incomplete=true; return items; }
  async loadRecordAttachments(recordId) {
    try { return (await this.background(`/records/${encodeURIComponent(this.resolve(recordId))}/attachments`)).items; }
    catch (error) { if (error instanceof StorageError && error.code === StorageError.CODES.NOT_FOUND) return []; throw error; }
  }
  attachmentUrl(id, { download = false } = {}) { return `${this.http.baseUrl}/attachments/${encodeURIComponent(id)}/content${download ? "?download=1" : ""}`; }
  // ---- Record updates (comments). IDs are the server's; the model's record IDs are resolved first.
  listComments(recordId) { return this.request("GET", `/records/${encodeURIComponent(this.resolve(recordId))}/comments`).then((r) => r.items); }
  mentionable(recordId) { return this.background(`/records/${encodeURIComponent(this.resolve(recordId))}/mentionable`).then((r) => r.items); }
  postComment(recordId, body) { return this.request("POST", `/records/${encodeURIComponent(this.resolve(recordId))}/comments`, body).then((r) => r.comment); }
  editComment(id, body) { return this.request("PATCH", `/comments/${encodeURIComponent(id)}`, body).then((r) => r.comment); }
  deleteComment(id) { return this.request("DELETE", `/comments/${encodeURIComponent(id)}`); }
  commentCounts(boardId) { return this.background(`/boards/${encodeURIComponent(this.resolve(boardId))}/comment-counts`).then((r) => r.counts || {}); }
  async deleteAttachment(id) { await this.request("DELETE", `/attachments/${encodeURIComponent(id)}`); }
  isSavedRecord(recordId) { return this.records.has(String(this.resolve(recordId))); }
  isSavedBoard(boardId) { return this.boards.has(String(this.resolve(boardId))); }
  // One file, streamed as the request body. XMLHttpRequest because fetch can't report upload progress. Resolves with
  // the attachment; rejects with { status, code, message } (status 0: the connection was lost).
  uploadAttachment(recordId, columnKey, blob, { name, key, onProgress } = {}) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", `${this.http.baseUrl}/records/${encodeURIComponent(this.resolve(recordId))}/attachments?column=${encodeURIComponent(columnKey)}`);
      xhr.timeout = 10 * 60 * 1000;
      xhr.setRequestHeader("Accept", "application/json");
      xhr.setRequestHeader("Content-Type", blob.type);
      xhr.setRequestHeader("X-File-Name", encodeURIComponent(name || blob.name || "file"));
      if (key) xhr.setRequestHeader("X-Upload-Key", key);
      if (this.http.csrfToken) xhr.setRequestHeader("X-CSRF-Token", this.http.csrfToken);
      xhr.upload.onprogress = (event) => { if (event.lengthComputable) onProgress?.(event.loaded / event.total); };
      xhr.onload = () => {
        let body = null;
        try { body = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
        if ((xhr.status === 200 || xhr.status === 201) && body?.attachment) return resolve(body.attachment);
        const code = body?.error?.code || null;
        if (this.http.csrfToken && (xhr.status === 401 || code === "CSRF_INVALID")) window.dispatchEvent(new CustomEvent("jarc-session-expired"));
        reject({ status: xhr.status, code, message: body?.error?.message || (xhr.status === 429 ? "Too many uploads at once. Try again in a moment." : "The upload failed. Try again.") });
      };
      xhr.onerror = () => reject({ status: 0, code: "OFFLINE", message: "The connection was lost during the upload. Try again." });
      xhr.ontimeout = () => reject({ status: 0, code: "TIMEOUT", message: "The upload took too long. Try again." });
      xhr.send(blob);
    });
  }
  // Global search across every board this person may see (the server applies the access rules).
  async searchRecords(q, { limit = 20 } = {}) { return this.request("GET", `/search?q=${encodeURIComponent(q)}&limit=${limit}`); }
  // Command Center (Phase 14): params is a URLSearchParams of validated filter values (see CommandCenter.params).
  // Saved view conditions, run by the server against every record of the board. New rows are kept like loaded ones.
  // → { records: all rows of this page as model rows, ids: their IDs in order, nextCursor }.
  async loadFiltered(boardId, { filter = null, also = null, q = null, orderBy = null, archived = false, group, cursor = null, limit = ResourceApiAdapter.PAGE_SIZE } = {}) {
    const board = this.boards.get(this.resolve(boardId));
    if (!board) throw new StorageError(StorageError.CODES.NOT_FOUND, "This board no longer exists. Reload to see the latest data.");
    const query = new URLSearchParams({ limit: String(limit) });
    if (filter) query.set("filter", JSON.stringify(filter));
    if (also) query.set("also", JSON.stringify(also));
    if (q) query.set("q", q);
    if (archived) query.set("archived", "true");
    if (group !== undefined) query.set("group", group === "" ? "none" : board.groups.find((g) => g.name === group)?.id ?? "none");
    // Review 12 minor 6 (rollback window): a release before T3 takes at most 4 sort entries, and this one sends pinned + up to 4.
    // If the server refuses that many, the last level is left out (pinned first stays) and every later request keeps to 4, so a
    // tab still running this code after a rollback keeps working (one level fewer) instead of failing until it is reloaded.
    const sortBy = (orderBy?.length ? orderBy : [{ key: "position", dir: "asc" }]).slice(0, this.orderByMax || ResourceApiAdapter.ORDER_BY_MAX);
    query.set("orderBy", JSON.stringify(sortBy));
    if (cursor) query.set("cursor", cursor);
    let page;
    try { page = await this.background(`/boards/${board.id}/records?${query}`); }
    catch (error) {
      // The server's text isn't read (ApiAdapter keeps only codes), so any 400 on a 5-entry sort is asked once more with 4; the
      // limit is remembered only when that works (another refusal comes back as it was).
      if (sortBy.length <= 4 || error?.code !== StorageError.CODES.VALIDATION_ERROR) throw error;
      query.set("orderBy", JSON.stringify(sortBy.slice(0, 4)));
      try { page = await this.background(`/boards/${board.id}/records?${query}`); } catch { throw error; }
      this.orderByMax = 4;
    }
    this.noteRestricted(board.id, page);
    // On the board only once it's merged (export: never). A copy here the board doesn't show yet is replaced by this newer one (a
    // re-read may have kept it at an older version: select all would show old values and a later save send an old version);
    // one the board shows is never replaced (storeLoaded).
    for (const r of page.items) this.storeLoaded(r);
    // restarted: the server's order changed since the cursor's page (a conversion paused or restored a sort): this is page 1 again.
    return { records: page.items.map((r) => this.modelRow(this.records.get(r.id), board)), ids: page.items.map((r) => r.id), nextCursor: page.nextCursor, restarted: page.restarted === true };
  }
  static ORDER_BY_MAX = 5; // pinned + 4 levels (domain/record-filter.js orderByForBoard)
  // → { total, groups: { group name: count } }.
  async countFiltered(boardId, { filter = null, also = null, q = null, archived = false } = {}) {
    const board = this.boards.get(this.resolve(boardId));
    if (!board) throw new StorageError(StorageError.CODES.NOT_FOUND, "This board no longer exists. Reload to see the latest data.");
    const query = new URLSearchParams();
    if (filter) query.set("filter", JSON.stringify(filter));
    if (also) query.set("also", JSON.stringify(also));
    if (q) query.set("q", q);
    if (archived) query.set("archived", "true");
    const { total, groups } = await this.budgeted("count", () => this.background(`/boards/${board.id}/records/count?${query}`));
    const nameOf = new Map(board.groups.map((g) => [g.id, g.name]));
    return { total, groups: Object.fromEntries(Object.entries(groups).map(([id, n]) => [nameOf.get(id) ?? id, n])) };
  }
  // T2 Quick filter counts: GET /boards/:id/records/facets for up to 8 columns. → { total, facets: { key: { values: [{ value,
  // count }], more } }, today }. Group values are group names ("" = no group), as the filter's group conditions use.
  // signal (Advanced filters value list): an obsolete search that is still waiting for a slot or a budget token is dropped.
  async facets(boardId, { keys, filter = null, also = null, q = null, archived = false, search = null, limit = null, signal = null } = {}) {
    // Never sent without real column keys (an empty key is refused by the server for the whole request): refused here, no request.
    if (!Array.isArray(keys) || !keys.length || keys.some((k) => typeof k !== "string" || !k.trim())) throw new StorageError(StorageError.CODES.VALIDATION_ERROR, "No column to count.");
    const board = this.boards.get(this.resolve(boardId));
    if (!board) throw new StorageError(StorageError.CODES.NOT_FOUND, "This board no longer exists. Reload to see the latest data.");
    const query = new URLSearchParams({ keys: keys.join(",") });
    if (filter) query.set("filter", JSON.stringify(filter));
    if (also) query.set("also", JSON.stringify(also));
    if (q) query.set("q", q);
    if (archived) query.set("archived", "true");
    if (search) query.set("search", search);
    if (limit) query.set("limit", String(limit));
    // The signal stops a search that hasn't been sent (no slot, no budget token, no request). One already sent is NOT cut off:
    // aborting the browser's request wouldn't stop the server's query, so the one facets slot stays taken until the answer
    // settles (or the request's own time-out), and never more than the allowed queries run at once. The caller ignores the late
    // answer (FilterValuePicker's sequence check).
    const r = await this.budgeted("facets", () => { if (signal?.aborted) throw ResourceApiAdapter.cancelled(); return this.background(`/boards/${board.id}/records/facets?${query}`); }, signal ? { signal } : {});
    return { total: r.total, facets: r.facets || {}, today: r.today || null };
  }
  // T3 (T2 risk): the server limits counts to 120 and Quick filter counts to 40 per person per 10 s (routes/resources.js). This tab
  // keeps to half of each (BUDGETS), so even two busy tabs stay under the limit: a request past its budget WAITS for a free slot
  // instead of being sent. If the server still answers 429 (several tabs at once), it is asked once more after RETRY_MS, so the
  // board's totals or the panel's counts arrive a little later instead of showing an error.
  static BUDGETS = Object.freeze({ count: Object.freeze({ per: 60, windowMs: 10000 }), facets: Object.freeze({ per: 20, windowMs: 10000 }) });
  static RETRY_MS = 3000;
  // Review 12 I3: the server runs at most 4 counts and 2 Quick counts per person at once (routes/in-flight.js); this tab keeps to
  // half of that, so two tabs fit too. A request past it waits here until one finishes.
  static IN_FLIGHT = Object.freeze({ count: 2, facets: 1 });
  static cancelled() { const e = new Error("The request was cancelled."); e.name = "AbortError"; return e; }
  // options.signal (an obsolete value search): refused before it takes a slot or a budget token; one waiting in line leaves the
  // line at once when aborted; one that was woken after its abort hands the slot straight on.
  async budgeted(kind, send, options = {}) {
    const signal = options.signal || null, cap = ResourceApiAdapter.IN_FLIGHT[kind] || 1, slots = ((this.inFlight ||= {})[kind] ||= { n: 0, line: [] });
    if (signal?.aborted) throw ResourceApiAdapter.cancelled();
    if (slots.n >= cap) {
      await new Promise((resolve, reject) => {
        const drop = () => { const i = slots.line.indexOf(wake); if (i >= 0) slots.line.splice(i, 1); reject(ResourceApiAdapter.cancelled()); };
        const wake = () => { signal?.removeEventListener?.("abort", drop); resolve(); };
        slots.line.push(wake);
        signal?.addEventListener?.("abort", drop, { once: true });
      });
      if (signal?.aborted) { slots.line.shift()?.(); throw ResourceApiAdapter.cancelled(); }
    }
    slots.n += 1;
    try { return await this.budgetedSend(kind, send, options); }
    finally { slots.n -= 1; slots.line.shift()?.(); }
  }
  async budgetedSend(kind, send, { now = () => Date.now(), wait = (ms) => new Promise((r) => setTimeout(r, ms)), signal = null } = {}) {
    const budget = ResourceApiAdapter.BUDGETS[kind], times = ((this.budgetTimes ||= {})[kind] ||= []);
    for (;;) {
      if (signal?.aborted) throw ResourceApiAdapter.cancelled(); // no budget token for a search nobody wants any more
      const t = now(); while (times.length && t - times[0] >= budget.windowMs) times.shift();
      if (times.length < budget.per) { times.push(t); break; }
      await wait(Math.max(5, budget.windowMs - (t - times[0]) + 5));
    }
    try { return await send(); }
    catch (error) {
      if (error?.code !== StorageError.CODES.RATE_LIMITED) throw error;
      await wait(ResourceApiAdapter.RETRY_MS);
      return send();
    }
  }
  // Connect picker: records of a linked board by name (contains), 20 at a time, as { items: [{ id, name }], next } (next: the
  // cursor of the following page, or null). Archived records are never offered (archived=false; the server refuses new links to
  // them anyway). Read straight from the server: nothing is cached here or added to any board on screen.
  async linkable(boardId, text = "", cursor = null) {
    const query = new URLSearchParams({ limit: "20", archived: "false", orderBy: JSON.stringify([{ key: "serial", dir: "asc" }]) });
    if (text) query.set("filter", JSON.stringify({ op: "and", rules: [{ key: "serial", cmp: "contains", values: [text] }] }));
    if (typeof cursor === "string" && cursor) query.set("cursor", cursor);
    const page = await this.background(`/boards/${encodeURIComponent(this.resolve(boardId))}/records?${query}`);
    return { items: (page.items || []).filter((r) => r && !r.archived).map((r) => ({ id: r.id, name: String(r.values?.serial ?? "") })), next: typeof page.nextCursor === "string" && page.nextCursor ? page.nextCursor : null };
  }
  // The linked-record drawer: one record by ID (GET /records/:id; the server answers 403 / 404 when this person can't see it).
  async linkedRecord(id) {
    if (!/^[0-9a-f]{24}$/.test(String(id || ""))) throw new StorageError(StorageError.CODES.NOT_FOUND, "Unavailable record");
    const { record } = await this.background(`/records/${id}`);
    return record;
  }
  // Backlinks (C3.1-5, GET /records/:id/backlinks, Connect on only): the records on boards this person can open that link to this
  // record, { items: [{ boardId, boardName, columnKey, columnLabel, recordId, name, archived }], partial? }. Hidden boards are left out
  // by the server with no count. null when the server has no such route (Connect off, or an older release) or isn't ready.
  async backlinks(id) {
    if (!/^[0-9a-f]{24}$/.test(String(id || ""))) return null;
    try { const out = await this.background(`/records/${id}/backlinks`); return out && out.status !== "unavailable" && Array.isArray(out.items) ? out : null; }
    catch (error) { if (error?.code === StorageError.CODES.NOT_FOUND) return null; throw error; }
  }
  // Connect / Mirror (GET /boards/:id/related): ids are server record IDs of this board (at most 200).
  async related(boardId, ids) {
    const board = this.boards.get(this.resolve(boardId));
    if (!board) throw new StorageError(StorageError.CODES.NOT_FOUND, "This board no longer exists. Reload to see the latest data.");
    const out = await this.background(`/boards/${board.id}/related?ids=${ids.slice(0, 200).map(encodeURIComponent).join(",")}`);
    // A broken column (C3.0-a) is left out of the cells like a restricted one (records pages list it in both), so it is kept
    // among the restricted keys here too: saved-view conditions on it are refused the same way.
    const broken = Array.isArray(out?.broken) ? out.broken : [];
    if (out && out.status !== "unavailable") this.noteRestricted(board.id, { restrictedColumns: [...(out.restricted || []), ...broken], brokenColumns: broken });
    return out;
  }
  // S0-B: what the server last said about the board's restricted Connect / Mirror columns (records pages carry
  // restrictedColumns only when there are some; /related lists them as restricted). null until the server has answered once.
  // C3.0-a: brokenColumns (Connect on only) — the Connect columns whose linked board was deleted.
  noteRestricted(boardId, page) {
    if (!page || typeof page !== "object") return;
    const keys = (list) => new Set(Array.isArray(list) ? list.filter((k) => typeof k === "string") : []);
    (this.restrictedSeen ||= new Map()).set(String(boardId), keys(page.restrictedColumns));
    (this.brokenSeen ||= new Map()).set(String(boardId), keys(page.brokenColumns));
  }
  restrictedColumns(boardId) { return this.restrictedSeen?.get(String(this.resolve(boardId))) || null; }
  brokenColumns(boardId) { return this.brokenSeen?.get(String(this.resolve(boardId))) || new Set(); }
  async searchStatus() { return this.background("/search/status"); }
  // serverMove: Connect is on and its storage is ready, so record moves between boards go through POST /boards/:id/records/move
  // (one server transaction that keeps links intact), only when the server says that route can run (features.recordMove: its
  // link storage is attached). Off or not offered: the browser's move (create there + delete here) as before.
  // connectWrites: false once the server has said Connect is switched off. Then an EMPTY Connect cell that adds nothing (a new
  // record, or a stored cell that is empty or missing) is not sent: the switched-off server refuses every write that names a Connect
  // key, even [], and such a cell changes no link. undefined (not asked yet) or true: cells are sent as before.
  async features() { const out = await this.background("/features"); this.columnSettings = out?.features?.columnSettings === true; this.serverMove = out?.features?.connectBoards === true && out?.features?.connectStatus !== "unavailable" && out?.features?.recordMove === true; this.connectWrites = out?.features?.connectBoards === true; return out; }
  // Board search beyond what's loaded (a large board): the server finds matches among all the board's records, and those
  // not loaded here are fetched so they appear like any other row. { records: model rows newly loaded, more }.
  async searchBoard(boardId, q) {
    const board = this.boards.get(this.resolve(boardId));
    if (!board) return { records: [], more: false };
    const { groups } = await this.background(`/search/global?type=record&boardId=${board.id}&q=${encodeURIComponent(q)}&limit=25`);
    const group = groups.find((g) => g.type === "record") || { items: [], more: false };
    const missing = group.items.map((i) => i.id).filter((id) => !this.records.has(id));
    const records = [];
    if (missing.length) {
      const page = await this.background(`/boards/${board.id}/records?ids=${missing.join(",")}&limit=100`);
      for (const r of page.items) { this.storeLoaded(r); records.push(this.modelRow(this.records.get(r.id), board)); }
    }
    return { records, more: Boolean(group.more) };
  }
  async searchGlobal(params) { return this.request("GET", `/search/global?${params.toString()}`); }
  // A search result's record, by its ID only (one GET /records/:id, which checks the person may read it): where it is now
  // (its board may have changed since the result was listed), whether it is archived, and the record as a model row of that
  // board, so it can be shown without loading the rest of the board. Nothing is stored here: a locate that is cancelled or refused
  // leaves no record behind that the model doesn't have (a save compares the two and would read it as removed). Only
  // adoptLocatedRecord stores it, in the same step as the model adds it (AppController.openSearchResult).
  // → { boardId, archived, record (the server's), known: board listed here } . signal: a newer search replaces it.
  async locateRecord(recordId, { signal = null } = {}) {
    const { record: r } = await this.background(`/records/${encodeURIComponent(recordId)}`, { signal });
    return { boardId: r.boardId, archived: Boolean(r.archived), record: r, known: this.boards.has(this.resolve(r.boardId)) };
  }
  // The located record joins this browser's copy of its board, as a model row for BoardModel.mergeLoadedRecords to add at once
  // (as FormsPanel.adoptCreatedRecord does): only when the board's records have started arriving (state not "none": a first load
  // replaces everything anyway) and the record is still on that board. Stored as any loaded record is (storeLoaded): no save
  // counts it until the board has it (mergeLoadedRecords → noteShown, in the same step); a copy the board already shows is kept;
  // a copy only loaded here is replaced only by a newer version (and is then no longer stale). → row or null.
  // Called only for a record the model's board doesn't have (AppController.openSearchResult). So a copy held here AS SHOWN means
  // the person removed it and that delete is still waiting to save: adding it back would undo the delete (withLoadsSince) and
  // the next save would create it again. A record a re-read found gone (vanishedIds) is not brought back either. Both → null.
  adoptLocatedRecord(record) {
    const board = record?.id ? this.boards.get(this.resolve(record.boardId)) : null;
    if (!board || !board.load || board.load.state === "none" || record.archived) return null;
    const id = String(record.id), cached = this.records.get(record.id);
    if (cached && cached.boardId !== board.id) return null;
    if (cached && this.recordAddedAt.get(id) !== Infinity) return null;
    // gone, or deleted here after the lookup read it (deletedHere), or deleted by the save still running here (syncDeleted: the
    // server has already deleted it; it becomes deletedHere only once that save succeeds)
    if (this.vanishedIds.has(id) || this.deletedHere.has(id) || this.syncDeleted?.has(id)) return null;
    this.storeLoaded(record);
    return this.modelRow(this.records.get(record.id), board);
  }
  async loadPeople(workspaceId) {
    const id = this.resolve(workspaceId);
    if (!this.workspaces.has(String(id))) return [];
    const { items } = await this.background(`/workspaces/${id}/people`);
    return items;
  }

  // ---- Notification feed: the shared activity log of every workspace this person can see, newest first. Each item
  // names who made the change (ID + the display name stored with the change; "Unknown user" for older entries).
  async loadActivityFeed({ limit = 50 } = {}) {
    const { items } = await this.background(`/activity?limit=${limit}`);
    return items.map((e) => {
      const board = e.boardId ? this.boards.get(e.boardId) : null, workspace = e.workspaceId ? this.workspaces.get(e.workspaceId) : null;
      return {
        id: e.id, at: e.createdAt, action: e.action, actorId: e.actorUserId ? `user:${e.actorUserId}` : null, actorName: e.actorName || null,
        text: ResourceApiAdapter.activityText(e, board), workspaceId: e.workspaceId, workspaceName: workspace?.name || "", boardId: e.boardId, boardName: board?.name || "",
        mentions: (e.changes || []).find((c) => c.field === "mentions")?.to || [], replyTo: (e.changes || []).find((c) => c.field === "replyTo")?.to || null,
        recordId: e.recordId, recordName: e.recordId ? String(this.records.get(e.recordId)?.values?.serial ?? "") : "",
        assigned: (e.changes || []).filter((c) => { const col = board?.columns.find((k) => `values.${k.key}` === c.field); return col?.type === "owner" && Array.isArray(c.to); }).map((c) => ({ to: c.to, from: Array.isArray(c.from) ? c.from : [] }))
      };
    });
  }
  // Who made a change, for the record's Activity: the person, and "via API key <name>" when one of their API keys made it.
  static activityBy(e) {
    const who = e.actorName || "Unknown user";
    return e.via?.kind === "api_token" ? `${who} via API key ${e.via.tokenName || "(unnamed)"}` : who;
  }
  static activityText(e, board) {
    const label = (field) => (field.startsWith("values.") ? board?.columns.find((c) => c.key === field.slice(7))?.label || field.slice(7) : field === "groupId" ? "Group" : field.charAt(0).toUpperCase() + field.slice(1));
    return e.summary || ({ "record.created": "Created a record", "record.deleted": "Deleted a record", "record.updated": e.changes?.length ? `Changed ${e.changes.map((c) => label(c.field)).join(", ")}` : "Updated a record", "workspace.created": "Created the workspace", "workspace.updated": "Updated the workspace", "workspace.deleted": "Deleted the workspace", "board.created": "Created the board", "board.updated": "Updated the board", "board.deleted": "Deleted the board" })[e.action] || e.action.replace(/[._]/g, " ");
  }

  // ---- Live updates: other people's saved changes -----------------------------------------------------------------
  // Two steps so a save can never interleave with an update of the cached server copy:
  //   fetchRemote(events)  network only — reads what the events point at; changes nothing here.
  //   commitRemote(plan)   synchronous — updates the cached server copy and returns { reconcile, summary } for the
  //                        model. The caller only commits when no save is in flight (otherwise it fetches again later).
  // Changes this tab made itself come back with the version already known here, and are skipped (no echo).
  static RECORD_ACTIONS = new Set(["record.created", "record.updated", "record.deleted"]);
  static STRUCTURE_ACTIONS = /^(member\.|workspace\.|board\.(created|deleted|moved)$)/;
  async fetchRemote(events) {
    const plan = { structure: null, boards: new Map(), records: new Map() };
    const structure = new Set(), boardIds = new Set(), recordsByBoard = new Map();
    for (const e of events) {
      if (ResourceApiAdapter.STRUCTURE_ACTIONS.test(e.action)) { structure.add(e.workspaceId); if (e.boardId) boardIds.add(e.boardId); }
      else if (ResourceApiAdapter.RECORD_ACTIONS.has(e.action) && e.recordId && e.boardId) (recordsByBoard.get(e.boardId) || recordsByBoard.set(e.boardId, new Set()).get(e.boardId)).add(e.recordId);
      else if (e.boardId) boardIds.add(e.boardId);
    }
    // A board that isn't loaded here has no records to update, but its count in the lists has just changed.
    for (const boardId of recordsByBoard.keys()) if (this.boards.get(boardId)?.load.state === "none") boardIds.add(boardId);
    const get = async (path) => { try { return await this.background(path); } catch (error) { if (error instanceof StorageError && error.code === StorageError.CODES.NOT_FOUND) return null; throw error; } };
    if (structure.size) {
      const { items } = await this.background("/workspaces");
      const boards = new Map();
      for (const w of items) if (structure.has(w.id) || !this.workspaces.has(w.id) || this.workspaces.get(w.id).version !== w.version) boards.set(w.id, (await this.background(`/workspaces/${w.id}/boards`)).items);
      plan.structure = { workspaces: items, boards };
    }
    for (const boardId of boardIds) {
      if (!this.boards.has(boardId)) continue; // new boards arrive with the workspace refresh above
      // The board, its records (if loaded here) and — for a board showing its saved copy, which has none — its history, all at
      // once. Fetching the history only sets the history kept here. A board deleted meanwhile: no records (404 → null).
      const state = this.boards.get(boardId).load.state;
      const [board, records] = await Promise.all([
        get(`/boards/${boardId}`),
        state !== "none" ? this.fetchAllRecords(boardId).catch((error) => { if (error instanceof StorageError && error.code === StorageError.CODES.NOT_FOUND) return null; throw error; }) : null,
        state === "cached" ? this.fetchActivity(boardId) : null
      ]);
      plan.boards.set(boardId, { board: board?.board || null, records: board ? records : null });
    }
    for (const [boardId, ids] of recordsByBoard) {
      const cached = this.boards.get(boardId);
      if (!cached || cached.load.state === "none" || plan.boards.has(boardId)) continue; // not open here, or reloaded whole
      if (ids.size > 25) { plan.boards.set(boardId, { board: (await get(`/boards/${boardId}`))?.board || null, records: await this.fetchAllRecords(boardId) }); continue; }
      plan.records.set(boardId, await Promise.all([...ids].map(async (id) => ({ id, record: (await get(`/records/${id}`))?.record || null }))));
    }
    return plan;
  }
  async fetchAllRecords(boardId) {
    const wanted = Math.max(this.boardRecords(boardId).length, 1), out = [];
    let cursor = null;
    do {
      const page = await this.background(`/boards/${boardId}/records?limit=${this.pageSize(this.boards.get(boardId))}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      if (!cursor) this.noteRestricted(boardId, page); // reloads and live refreshes see access changes too
      out.push(...page.items); cursor = page.nextCursor;
    } while (cursor && out.length < (this.boards.get(boardId)?.recordCount > ResourceApiAdapter.FULL_LOAD_LIMIT ? 1 : Math.max(wanted, ResourceApiAdapter.FULL_LOAD_LIMIT)));
    return { items: out, partial: Boolean(cursor) };
  }
  commitRemote(plan) {
    const reconcile = new ResourceReconcile();
    // boardConfig: boards whose own document (name, columns, views…) changed — not just their records.
    // refreshed: boards that were showing their saved copy and now show the server's. stale: such boards whose answer predates a
    // save made here (they stay on the copy and are asked for again).
    const summary = { records: [], removed: [], boards: new Set(), boardConfig: new Set(), removedBoards: new Set(), structure: false, refreshed: new Set(), stale: new Set() };
    const fields = (a, b) => [...new Set([...Object.keys(a?.values || {}), ...Object.keys(b?.values || {})])].filter((k) => !resourceSame(a?.values?.[k], b?.values?.[k]));
    // Workspaces and board lists.
    if (plan.structure) {
      const listed = new Set(plan.structure.workspaces.map((w) => w.id));
      for (const id of [...this.workspaces.keys()]) if (!listed.has(id)) {
        for (const b of [...this.boards.values()].filter((x) => x.workspaceId === id)) { this.forgetBoard(b.id); summary.removedBoards.add(b.id); }
        this.workspaces.delete(id); reconcile.removeWorkspace(id); summary.structure = true;
      }
      for (const w of plan.structure.workspaces) {
        const known = this.workspaces.get(w.id);
        const newer = !known || w.version > known.version;
        if (newer) { this.workspaces.set(w.id, this.workspaceFrom(w)); summary.structure = true; }
        const boards = plan.structure.boards.get(w.id);
        if (!known) {
          for (const b of boards || []) this.boards.set(b.id, this.boardFrom(b));
          const { boards: modelBoards, ...rest } = this.modelWorkspaces().find((x) => x.id === w.id);
          reconcile.addWorkspace({ ...rest, boards: modelBoards });
          for (const mb of modelBoards) this.noteShown(mb.records.map((r) => r.id)); // the board has every record here now
          continue;
        }
        if (newer) { const { boards: _ignored, ...rest } = this.modelWorkspaces().find((x) => x.id === w.id); reconcile.replaceWorkspace(w.id, rest); }
        if (!boards) continue;
        const ids = new Set(boards.map((b) => b.id));
        for (const b of [...this.boards.values()].filter((x) => x.workspaceId === w.id && !ids.has(x.id))) { this.forgetBoard(b.id); reconcile.removeBoard(b.id); summary.removedBoards.add(b.id); summary.structure = true; }
        for (const b of boards) {
          const cached = this.boards.get(b.id);
          if (!cached || cached.workspaceId !== w.id) {
            if (cached) reconcile.removeBoard(b.id); // moved here from another workspace
            this.boards.set(b.id, this.boardFrom(b));
            const added = this.modelBoard(this.boards.get(b.id));
            reconcile.addBoard(w.id, added);
            this.noteShown(added.records.map((r) => r.id)); // the board has every record here now (also ones only a page had read)
            summary.structure = true;
          } else if (b.version > cached.version) { this.boards.set(b.id, this.boardFrom(b)); reconcile.replaceBoard(b.id, this.modelBoardFields(this.boards.get(b.id))); summary.boards.add(b.id); summary.boardConfig.add(b.id); }
        }
      }
    }
    // Whole boards (columns, groups, views, batches).
    for (const [boardId, { board, records }] of plan.boards) {
      if (!this.boards.has(boardId)) continue;
      if (!board) { this.forgetBoard(boardId); reconcile.removeBoard(boardId); summary.removedBoards.add(boardId); continue; }
      // Imported and colleagues' records don't change the board's version, so its count is taken on its own.
      if (board.recordCount !== undefined && board.recordCount !== this.boards.get(boardId).recordCount) { this.boards.get(boardId).recordCount = board.recordCount; reconcile.replaceBoard(boardId, { recordCount: board.recordCount }); summary.boards.add(boardId); }
      let changed = false;
      if (board.version > this.boards.get(boardId).version) { this.boards.set(boardId, this.boardFrom(board)); reconcile.replaceBoard(boardId, this.modelBoardFields(this.boards.get(boardId))); changed = true; summary.boardConfig.add(boardId); }
      if (records) {
        const before = new Map(this.boardRecords(boardId).map((r) => [r.id, r.version]));
        const same = before.size === records.items.length && records.items.every((r) => before.get(r.id) === r.version);
        const older = records.items.some((r) => before.has(r.id) && r.version < before.get(r.id)); // fetched before a newer save here
        // A move's copy whose create got no answer (uncertainIds: the original's ID → this board): the whole board has now been read
        // again, so a copy that was stored is here as a record of its own, and the original can be moved again.
        if (!records.partial && !older) for (const [id, at] of this.uncertainIds) if (at === boardId && this.records.has(id)) this.uncertainIds.delete(id);
        // A saved copy (state "cached") is always replaced by the server's records, even when they match: that ends the
        // "saved copy" state and brings each record's history. Records deleted since are dropped; none is ever brought back.
        const fromCopy = this.boards.get(boardId).load.state === "cached";
        if (fromCopy && older) summary.stale.add(boardId);
        else if (fromCopy && same) {
          // The saved copy was current: nothing to replace. Only its state, its count and the history it lacked (the board's,
          // and the rows that have some) change — a fraction of the work of replacing every row.
          const b = this.boards.get(boardId); b.load.state = "full"; b.load.cachedAt = undefined; b.recordCount = records.items.filter((r) => !r.archived).length;
          for (const id of Object.keys(b.load.recordActivity || {})) { const r = this.records.get(id); if (r && r.boardId === boardId) { reconcile.replaceRecord(boardId, this.modelRow(r, b)); this.noteShown([id]); } }
          reconcile.replaceBoard(boardId, { activity: resourceClone(b.load.activity), recordCount: b.recordCount });
          summary.refreshed.add(boardId); changed = true;
        }
        else if ((!same || fromCopy) && !older) {
          for (const r of this.boardRecords(boardId)) this.records.delete(r.id);
          for (const r of records.items) this.records.set(r.id, this.recordFrom(r));
          const b = this.boards.get(boardId); b.load.state = records.partial ? "partial" : "full"; b.load.cachedAt = undefined; if (!records.partial) b.recordCount = records.items.filter((r) => !r.archived).length; // a partial reload saw only part of the board
          reconcile.replaceBoardRecords(boardId, this.boardRecords(boardId).map((r) => this.modelRow(r, b)));
          if (fromCopy) { reconcile.replaceBoard(boardId, { activity: resourceClone(b.load.activity), recordCount: b.recordCount }); summary.refreshed.add(boardId); this.markDirty(boardId); }
          changed = true;
        }
      }
      if (changed) summary.boards.add(boardId);
    }
    // Single records.
    for (const [boardId, items] of plan.records) {
      const b = this.boards.get(boardId); if (!b) continue;
      for (const { id, record } of items) {
        const cached = this.records.get(id);
        // Deleted: also taken off the board when only the board still had it (the record already left this copy) — except a record
        // this tab deleted itself: that is its own delete coming back, already off the board, and must not clear undo (applyRemote).
        if (!record) {
          if (cached) { this.records.delete(id); summary.removed.push({ boardId, id }); }
          if (cached || !this.deletedHere.has(String(id))) reconcile.removeRecord(boardId, id);
          continue;
        }
        if (record.boardId !== boardId) continue;
        // Kept here but not on the board yet (a re-read found it): shown now, even when this copy is already current.
        const unshown = Boolean(cached) && this.recordAddedAt.get(String(id)) === Infinity;
        if (cached && record.version <= cached.version && !unshown) continue; // already known (often this tab's own save) or older than what's here
        const next = cached && record.version < cached.version ? cached : this.recordFrom(record);
        this.records.set(id, next);
        reconcile.replaceRecord(boardId, this.modelRow(next, b)); this.noteShown([id]); // on the board from now on (added if it wasn't)
        summary.records.push({ boardId, id, isNew: !cached || unshown, fields: cached ? fields(cached, next) : [], order: Boolean(cached && (cached.position !== next.position || cached.groupId !== next.groupId || cached.archived !== next.archived || cached.pinned !== next.pinned)) });
      }
    }
    return { reconcile, summary };
  }

  // Board history (read-only). Shown in the board's activity and the record drawer; failures are not fatal.
  async fetchActivity(boardId) {
    const board = this.boards.get(boardId);
    try {
      const { items } = await this.request("GET", `/boards/${boardId}/activity?limit=80`);
      const label = (field) => (field.startsWith("values.") ? board.columns.find((c) => c.key === field.slice(7))?.label || field.slice(7) : field === "groupId" ? "Group" : field.charAt(0).toUpperCase() + field.slice(1));
      const text = (e) => (e.action === "attachment.added" ? `Added file ${e.summary}` : e.action === "attachment.removed" ? `Removed file ${e.summary}` : "") || e.summary || ({ "record.created": "Record created", "record.deleted": "Record deleted", "record.updated": e.changes.length ? `Changed ${e.changes.map((c) => label(c.field)).join(", ")}` : "Record updated" })[e.action] || e.action.replace(/[._]/g, " ");
      board.load.activity = items.map((e) => ({ id: e.id, text: text(e), at: e.createdAt }));
      board.load.recordActivity = {};
      for (const e of [...items].reverse()) if (e.recordId) (board.load.recordActivity[e.recordId] ||= []).push({ at: e.createdAt, text: text(e), by: ResourceApiAdapter.activityBy(e) });
    } catch (error) { if (!(error instanceof StorageError)) throw error; }
  }
  async loadBoardRecords(boardId, { more = false } = {}) {
    const board = this.boards.get(this.resolve(boardId));
    if (!board) throw new StorageError(StorageError.CODES.NOT_FOUND, "This board no longer exists. Reload to see the latest data.");
    if (!more && board.load.state === "none") { const cached = await this.loadCachedBoard(board); if (cached) return cached; }
    const ids = await this.fetchRecords(board.id, { more });
    if (!more) await this.fetchActivity(board.id);
    return { records: ids.map((id) => this.modelRow(this.records.get(id), board)), activity: more ? null : resourceClone(board.load.activity), state: board.load.state };
  }
  // The board's saved copy in this browser, shown while the server's copy is fetched (state "cached": the caller asks for
  // it to be checked at once — see BoardModel.ensureBoardRecords). Used only when this board was just listed by the server
  // for this person (so they may still see it), with the same version (columns and groups unchanged) and no more records
  // than load at once. Anything else: null, and the board loads from the server as before.
  async loadCachedBoard(board) {
    if (!this.cache || board.recordCount > ResourceApiAdapter.FULL_LOAD_LIMIT) return null;
    const entry = await this.cache.read(board.id, { version: board.version });
    // The board may have changed while the copy was read (a live update, another load): then the copy isn't used.
    if (!entry || this.boards.get(board.id) !== board || board.load.state !== "none" || board.version !== entry.boardVersion) return null;
    for (const r of entry.records) this.storeLoaded(r);
    board.load = { ...board.load, state: "cached", cursor: null, cachedAt: entry.savedAt };
    return { records: this.boardRecords(board.id).map((r) => this.modelRow(r, board)), activity: [], state: "cached", cachedAt: entry.savedAt };
  }
  boardLoadState(boardId) {
    const board = this.boards.get(this.resolve(boardId));
    if (!board) return null;
    return { state: board.load.state, total: board.recordCount, loaded: board.load.state === "partial" ? this.boardRecords(board.id).length : undefined, ...(board.load.state === "cached" ? { cachedAt: board.load.cachedAt } : {}) };
  }
  // Reloads the records already loaded for a board (after schema changes and conflicts) and returns model rows.
  // guard (inside a save, syncBoard): { keys, groups } this save's own column / group change rewrote on the server. The board isn't
  // given these copies, so a shown record that changed in any other way (a colleague's edit) keeps the copy it had: its version
  // goes with the board's values, and a save of it is refused as a conflict instead of undoing that edit. Without guard (recover)
  // the board is given what's read here.
  // readIds (optional Set): filled with the IDs this re-read read (the others it returns are only loaded here, not read again).
  async refreshBoardRecords(boardId, { guard = null, readIds = null } = {}) {
    const board = this.boards.get(boardId);
    if (board.load.state === "none") { for (const r of this.boardRecords(boardId)) this.records.delete(r.id); return []; }
    const wanted = Math.max(this.boardRecords(boardId).length, 1);
    // Everything is read first and applied in one step at the end: if a request fails, the records here stay exactly as they
    // were (none goes missing, so no later save takes the board's rows for new ones and creates copies).
    const shownAtStart = this.boardRecords(boardId).filter((r) => this.recordAddedAt.get(String(r.id)) !== Infinity).map((r) => r.id);
    const read = new Map();
    let cursor = null, count = 0;
    do {
      const page = await this.request("GET", `/boards/${boardId}/records?limit=${this.pageSize(board)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      for (const r of page.items) { read.set(r.id, r); count += 1; }
      cursor = page.nextCursor;
    } while (cursor && count < (board.recordCount > ResourceApiAdapter.FULL_LOAD_LIMIT ? 1 : Math.max(wanted, ResourceApiAdapter.FULL_LOAD_LIMIT)));
    // Records the board shows that the pages didn't reach (a large board's later pages, a server view's pages) are read again by
    // ID. Records only loaded here (an export's pages, never shown) aren't: they are let go of below and load again when asked.
    const missing = shownAtStart.filter((id) => !read.has(id)), asked = new Set(missing);
    for (let i = 0; i < missing.length; i += 100) {
      const page = await this.request("GET", `/boards/${boardId}/records?ids=${missing.slice(i, i + 100).join(",")}&limit=100`);
      for (const r of page.items) read.set(r.id, r);
    }
    for (const id of read.keys()) readIds?.add(String(id));
    // Applied as the records are NOW (a page may have stored or shown some while this read): stamps of records already here are
    // kept as they are now (shown stays shown, also one a page showed meanwhile).
    for (const old of this.boardRecords(boardId)) {
      if (read.has(old.id)) continue;
      const shown = this.recordAddedAt.get(String(old.id)) !== Infinity;
      if (asked.has(old.id) && shown) {
        // Gone from the board on the server (deleted or moved by someone else): no save may create it again, and the board lets
        // go of it when this save ends (sync).
        this.records.delete(old.id);
        this.vanishedIds.set(String(old.id), boardId);
        this.syncVanished?.set(String(old.id), boardId);
      }
      // Records only loaded here (not shown, not read again) stay exactly as they are: no save counts them, and a page about to
      // show them (select all, BoardModel.completeServerView) still finds them here — and reads them again first (currentLoaded).
      else if (!shown) this.staleLoaded.set(String(old.id), boardId);
    }
    for (const r of read.values()) {
      const old = this.records.get(r.id), now = this.recordFrom(r);
      this.staleLoaded.delete(String(r.id));
      // A record the board doesn't have yet (a colleague's new record) is kept like a loaded page: not counted until it's shown.
      if (!old) { this.records.set(r.id, now); this.recordAddedAt.set(String(r.id), Infinity); continue; }
      // The cells this save's column change rewrote on the server (from → to): if the save fails later, the board takes them
      // where it still shows the old value (sync), so the next save doesn't write the old values back.
      if (guard && !guard.groups && this.syncMerges && this.recordAddedAt.get(String(r.id)) !== Infinity) {
        const cells = [...guard.keys].filter((k) => !resourceSame(old.values?.[k], now.values?.[k])).map((key) => ({ key, from: resourceClone(old.values?.[key]), to: resourceClone(now.values?.[key]) }));
        if (cells.length) this.syncMerges.push({ boardId, id: r.id, cells });
      }
      if (guard && this.recordAddedAt.get(String(r.id)) !== Infinity && !ResourceApiAdapter.sameRecordExcept(old, now, guard)) {
        // Changed by someone else too: keep the version (and values) the board's copy is based on, with only this save's own
        // rewrite (guard keys / group) taken over; this save sends nothing for those (syncKept), a later save of it is a conflict.
        const kept = { ...old, values: { ...old.values } };
        for (const k of guard.keys) { if (now.values && k in now.values) kept.values[k] = resourceClone(now.values[k]); else delete kept.values[k]; }
        if (guard.groups) kept.groupId = now.groupId ?? null;
        this.records.set(r.id, kept);
        this.syncKept?.set(String(r.id), guard);
        continue;
      }
      this.records.set(r.id, now);
    }
    board.load.state = cursor ? "partial" : "full";
    board.load.cursor = cursor || null;
    return this.boardRecords(boardId).map((r) => this.modelRow(r, board));
  }

  // ---- Save ----------------------------------------------------------------------------------------------------
  // mark: recordMark() when this state was taken (StorageService.commit); without it every record here is compared (as before).
  async commitState(change, { data, user }, { mark } = {}) {
    const reconcile = new ResourceReconcile();
    this.autoCommit = change?.auto === true; // MINOR-4: an automatic retry is not activity (see request); saves run one at a time
    try {
      await this.sync(change, data, reconcile, mark);
      // Only what was saved: a refused change is rolled back with its notification ("Added …"), which names the record. Written here it
      // stayed in this browser although the record was never created, also after Lock.
      this.saveUserState(user || {}, data || {});
      return { reconcile };
    } catch (error) {
      const failure = error instanceof StorageError ? error : new StorageError(StorageError.CODES.INTERNAL_ERROR, "Something went wrong and your change wasn't saved.", error);
      if ([StorageError.CODES.CONFLICT, StorageError.CODES.NOT_FOUND].includes(failure.code) && error.context) await this.recover(error.context, reconcile);
      failure.reconcile = reconcile;
      throw failure;
    } finally {
      this.autoCommit = false;
    }
  }

  // The model's state with temporary IDs already replaced by the server IDs this adapter knows.
  resolveTarget(workspaces) {
    const target = resourceClone(workspaces || []);
    for (const w of target) {
      w.id = this.resolve(w.id);
      for (const b of w.boards || []) {
        b.id = this.resolve(b.id);
        b.records = (b.records || []).map((r) => ({ ...r, id: this.resolve(r.id) }));
        for (const v of b.savedViews || []) v.id = this.resolve(v.id);
      }
    }
    return target;
  }
  // unsent: refused here before anything was sent, so trying the same again can't succeed (BoardModel.rollback).
  blocked(unsent = false) { return Object.assign(new StorageError(StorageError.CODES.INTERNAL_ERROR, "This change would have removed shared data unexpectedly, so it wasn't saved. Reload to see the latest data."), unsent ? { blocked: true } : {}); }
  // Asked before the first request of a save, so a change JARC can't send whole is refused whole. Two things are never sent:
  // records missing from the state when the change isn't one that removes records, and a move between boards that isn't whole. A move
  // is a copy there and a delete here: with only one half left in the state (a board was read again while it waited), or with a copy whose
  // create got no answer (syncRecords leaves it out), the delete alone would lose the record and the copy alone would double it.
  unsendable(change, target) {
    const homes = new Map(), removes = ResourceApiAdapter.DELETE_OPS.records.includes(change.op), mark = this.syncMark;
    const moved = change.op === "moveRecord" ? new Set([change.recordId, ...(change.recordIds || [])].filter((id) => id != null).map((id) => String(this.resolve(id)))) : new Set();
    for (const w of target) for (const b of w.boards || []) for (const r of b.records || []) { const id = String(r.id); (homes.get(id) || homes.set(id, []).get(id)).push(String(b.id)); }
    for (const w of target) for (const b of w.boards || []) {
      if (!this.boards.has(String(b.id))) continue;
      const here = String(b.id);
      for (const r of this.boardRecords(b.id)) {
        // elsewhere: on another board the server has. A duplicated board holds new records under its source's IDs: not when this save
        // creates the board, nor while an earlier save that created it left those records to Retry (boardSeeds).
        const id = String(r.id), at = homes.get(id) || [], stays = at.includes(here), elsewhere = at.some((x) => x !== here && this.boards.has(x) && !this.boardSeeds.get(x)?.has(id));
        if (elsewhere && (stays || this.uncertainIds.has(id))) return true;
        if (stays || (mark !== null && (this.recordAddedAt.get(id) ?? 0) > mark)) continue;
        if (!removes || (moved.has(id) && !elsewhere)) return true;
      }
    }
    return false;
  }

  async sync(change, data, reconcile, mark = null) {
    this.syncCreated = [];         // a move's copies this save stored (and, in a moveRecord save, its other new records): settleCopies
    this.syncMove = change.op === "moveRecord";
    this.syncWrites = 0;           // writes of this save the server answered as done (request)
    this.syncCopyWrites = 0;       // of those, the requests that created only records settleCopies can remove again (createRecords)
    this.syncStored = [];          // new records this save stored, except a move's copies (settleCopies)
    this.serverMoved = change.op === "moveRecord" && this.serverMove === true ? new Set() : null;
    this.syncMark = Number.isFinite(mark) ? mark : null;
    this.syncVanished = new Map(); // id → board: shown records a re-read in this save found gone (refreshBoardRecords)
    this.syncKept = new Map();     // id → guard: records a re-read kept at the board's version (refreshBoardRecords)
    this.syncSchema = new Map();   // board → column / group changes this save already made on the server (schemaCall)
    this.syncMerges = [];          // cells those changes rewrote on the server (refreshBoardRecords)
    this.syncDeleted = new Set();  // records this save deleted (deleteRecords): counted as deletedHere only if the save succeeds
    try { const out = await this.syncChange(change, data, reconcile); for (const id of this.syncDeleted) this.deletedHere.add(id); this.boardSeeds.clear(); return out; }
    catch (error) {
      // The save failed after changing a board's columns or groups on the server: only those changes (and the cells they
      // rewrote, where the board still shows the old value) are taken into the board, so the next save never undoes them
      // (deleting a new column again, converting a type back, putting old options back, creating a deleted group again).
      // Everything else stays as it is, also the person's unsaved edits that Retry saves.
      for (const [id, steps] of this.syncSchema) {
        const s = this.boards.get(id); if (s) reconcile.keepSchema(id, steps, s.columns, s.columnState ?? null);
      }
      for (const { boardId, id, cells } of this.syncMerges) reconcile.mergeCells(boardId, id, cells);
      // Part of this save is stored: what it held is never called "not saved" (BoardModel.rollback). Only writes of this save the
      // server answered as done count, and not a move's copies that were removed again (settleCopies), nor the requests removing them.
      const answered = this.syncWrites, undone = this.syncCreated.length ? await this.settleCopies(error, reconcile) : false;
      if (answered - (undone ? this.syncCopyWrites : 0) > 0) reconcile.partial = true;
      // The failing request was answered by a server error, which may come after the write (BoardModel.rollback: unsure).
      if (Number(error?.cause?.status) >= 500) reconcile.unsure = true;
      // New records it had stored stay on the server: the board keeps them, and Retry sends only the rest.
      for (const { boardId, id } of this.syncStored) {
        const record = this.records.get(String(id)), board = this.boards.get(String(boardId));
        if (record && board) { reconcile.created.push({ boardId, row: this.modelRow(record, board) }); this.noteShown([id]); }
      }
      throw error;
    } finally {
      // Records someone else deleted or moved meanwhile leave the board, whether or not this save went through.
      for (const [id, boardId] of this.syncVanished) reconcile.removeRecord(boardId, id);
      this.syncCreated = null; this.syncMove = false; this.syncTarget = null; this.syncKeptIds = null; this.syncWrites = null; this.syncCopyWrites = null; this.syncStored = null; this.serverMoved = null; this.syncMark = null; this.syncVanished = null; this.syncKept = null; this.syncSchema = null; this.syncMerges = null; this.syncDeleted = null;
    }
  }
  // A save that had stored a move's copies failed. A move copies records to the other board first, then removes the originals. The
  // rule, per record: the original is never removed without a confirmed copy, and a confirmed copy is never taken back unless the
  // original is confirmed still there. Nothing about a move is remembered afterwards, and no later save finishes one.
  // - Original confirmed removed (its delete was answered, before a later one failed): that record's move is done, as in a save that
  //   succeeded. The copy stays and keeps standing for the original everywhere (the ID mapping stays, also in the undo history); the
  //   original leaves its board.
  // - The delete of the originals got no answer (error.unknownDelete): the original may be gone, so the copy stays on the server. This
  //   tab lets go of it exactly as of a copy whose create got no answer (uncertainIds): nothing of the move is sent again (unsendable),
  //   Review lists the move as unconfirmed, and the copy comes with the next read of its board, as a record of its own.
  // - Anything else (the delete was refused, e.g. a colleague changed the original, or the save failed before any delete): the
  //   original is still there, so the copy is removed again and its ID forgotten; the move leaves nothing behind. A copy whose own
  //   removal fails may still exist: this tab lets go of it in the same way.
  // Other new records of a moveRecord save (Retry sends several changes at once) are removed with the copies, or stay as stored.
  // Returns whether everything it had created was removed again.
  async settleCopies(error, reconcile) {
    let undone = true;
    const stored = (c) => { undone = false; this.syncStored.push({ boardId: c.boardId, id: c.id }); };
    const moved = (c) => { stored(c); this.deletedHere.add(String(c.from)); reconcile.removeRecord(c.home, c.from); reconcile.removeRecord(c.home, c.id); };
    const letGo = (c) => {
      if (!c.copy) { stored(c); return; }
      undone = false;
      const r = this.records.get(String(c.id)), board = this.boards.get(String(c.boardId));
      if (r) { if (!r.archived && board) board.recordCount = Math.max(0, board.recordCount - 1); this.records.delete(String(c.id)); this.recordAddedAt.delete(String(c.id)); }
      this.aliases.delete(String(c.from)); reconcile.ids.delete(String(c.from)); this.uncertainIds.set(String(c.from), c.boardId);
      if (error && typeof error === "object") { error.unconfirmedCreate = true; error.unconfirmedKind ||= "record"; }
    };
    const back = new Map();
    for (const c of this.syncCreated) {
      if (c.copy && !this.records.has(String(c.from))) moved(c);
      else if (error?.unknownDelete) letGo(c);
      else (back.get(c.boardId) || back.set(c.boardId, []).get(c.boardId)).push(c);
    }
    for (const [boardId, list] of back) {
      try { await this.deleteRecords(boardId, list.map(({ id, expectedVersion }) => ({ id, expectedVersion }))); } catch { /* the original error is reported */ }
      for (const c of list) { if (this.records.has(String(c.id))) letGo(c); else { this.aliases.delete(String(c.from)); reconcile.ids.delete(String(c.from)); } }
    }
    return undone;
  }
  async syncChange(change, data, reconcile) {
    // A per-user change has nothing to send. Comparing its snapshot with the server copy anyway could only misfire:
    // a board's records may still be loading into the model (e.g. right after startup), which looks like deletions
    // and was refused with a false "wasn't saved" error.
    if ((change.ops || [change.op]).every((op) => ResourceApiAdapter.USER_ONLY_OPS.includes(op))) return;
    const target = this.resolveTarget(data.workspaces);
    // PE-1: a new workspace or board whose create got no answer may exist on the server: never created again (no duplicate, also
    // not by Retry or the automatic retry). It leaves the state, with everything in it; the server's copy, if any, comes with the
    // next read of the workspace lists (AppController.retrySave).
    for (let i = target.length - 1; i >= 0; i--) {
      const w = target[i];
      if (!this.workspaces.has(String(w.id)) && this.uncertainIds.has(String(w.id))) { reconcile.removeWorkspace(w.id); target.splice(i, 1); continue; }
      w.boards = (w.boards || []).filter((b) => { const drop = !this.boards.has(String(b.id)) && this.uncertainIds.has(String(b.id)); if (drop) reconcile.removeBoard(b.id); return !drop; });
    }
    const allowed = (kind) => ResourceApiAdapter.DELETE_OPS[kind].includes(change.op);
    const targetBoardIds = new Set(target.flatMap((w) => (w.boards || []).map((b) => String(b.id))));
    const goneWorkspaces = [...this.workspaces.keys()].filter((id) => !target.some((w) => String(w.id) === id));
    const goneBoards = [...this.boards.values()].filter((b) => !targetBoardIds.has(b.id) && !goneWorkspaces.includes(b.workspaceId)).map((b) => b.id);
    if ((goneWorkspaces.length && !allowed("workspaces")) || (goneBoards.length && !allowed("boards"))) throw this.blocked(true);
    if (this.unsendable(change, target)) throw this.blocked(true);
    this.syncTarget = target; // for createRecords: which records the state takes off their board (leavingBoard)

    for (const w of target) if (!this.workspaces.has(String(w.id))) await this.createWorkspace(w, reconcile);
    const created = new Set();
    for (const w of target) for (const b of w.boards || []) {
      if (!this.boards.has(String(b.id))) { await this.createBoard(w.id, b, reconcile); created.add(b.id); }
      else if (this.boards.get(b.id).workspaceId !== w.id) await this.moveBoard(b.id, w.id);
    }
    for (const w of target) await this.updateWorkspace(w);
    const deletions = [];
    for (const w of target) for (const b of w.boards || []) if (!created.has(b.id)) await this.syncBoard(b, change, reconcile, deletions);
    await this.syncOrder(target);
    const byBoard = new Map();
    // Records the server moved (Connect on) are already gone from their old board: nothing to delete there.
    for (const d of deletions) if (!this.serverMoved?.has(String(d.id))) (byBoard.get(d.boardId) || byBoard.set(d.boardId, []).get(d.boardId)).push(d);
    try { for (const [boardId, list] of byBoard) await this.deleteRecords(boardId, list); }
    catch (error) {
      // No answer (or a server failure, which may come after the write): the records of that request may be gone. A move's copies
      // are then never taken back (settleCopies, called by sync for every failure), and the save's outcome is unknown. Only a save that
      // stored a move's copy is classified this way: any other delete keeps its outcome exactly as the server answered it.
      if (this.syncCreated.some((c) => c.copy) && error && typeof error === "object" && (error.unconfirmed || Number(error.cause?.status) >= 500)) {
        if (!error.unconfirmed) { error.unconfirmed = true; error.message = "The JARC server reported an error after receiving this, so JARC can't tell whether the records were moved."; }
        error.unknownDelete = true;
      }
      throw error;
    }
    for (const id of goneBoards) await this.deleteBoard(id);
    for (const id of goneWorkspaces) await this.deleteWorkspace(id);
  }

  // ---- Workspaces
  async createWorkspace(w, reconcile) {
    const body = { name: String(w.name || "").trim() || "Untitled workspace", description: w.description || "" };
    if (typeof w.icon === "string" && w.icon) body.icon = w.icon.trim().slice(0, 40); // icon:name, emoji or short text (server-validated)
    if (typeof w.color === "string" && /^#[0-9a-f]{3,8}$/i.test(w.color)) body.color = w.color;
    const { workspace } = await this.request("POST", "/workspaces", body, { kind: "workspaces" }).catch((error) => { if (ResourceApiAdapter.uncertainCreate(error)) { this.uncertainIds.set(String(w.id), "workspace"); error.unconfirmedCreate = true; error.unconfirmedKind = "workspace"; } throw error; });
    this.workspaces.set(workspace.id, this.workspaceFrom(workspace));
    this.alias(w.id, workspace.id, reconcile);
    w.id = workspace.id;
  }
  async updateWorkspace(w) {
    const s = this.workspaces.get(w.id), set = {};
    for (const field of ["name", "description", "icon", "color", "archived"]) {
      let value = w[field];
      if (value === undefined) continue;
      if (field === "archived") value = Boolean(value);
      if (field === "name") value = String(value).trim();
      if (field === "icon") value = String(value).trim().slice(0, 40);
      if (field === "color" && !(value === "" || /^#[0-9a-f]{3,8}$/i.test(value))) continue;
      if (value !== s[field]) set[field] = value;
    }
    if (Object.keys(set).length) await this.patchWorkspace(w.id, set);
  }
  async patchWorkspace(id, set) {
    const s = this.workspaces.get(id);
    const { workspace } = await this.request("PATCH", `/workspaces/${id}`, { expectedVersion: s.version, ...set }, { kind: "workspace", id });
    this.workspaces.set(id, this.workspaceFrom(workspace));
  }
  async deleteWorkspace(id) {
    const s = this.workspaces.get(id);
    try { await this.request("DELETE", `/workspaces/${id}?expectedVersion=${s.version}`, undefined, { kind: "workspace", id }); }
    catch (error) { if (error.code !== StorageError.CODES.NOT_FOUND) throw error; } // already gone: nothing to do
    for (const b of [...this.boards.values()].filter((x) => x.workspaceId === id)) this.forgetBoard(b.id);
    this.workspaces.delete(id);
  }

  // ---- Boards
  columnsPayload(columns) {
    return (columns || []).map((c) => {
      const out = {};
      for (const field of ResourceApiAdapter.COLUMN_FIELDS) if (c[field] !== undefined) out[field] = c[field];
      out.label = String(out.label ?? "").trim();
      out.required = Boolean(out.required); out.visible = out.visible !== false;
      if (out.defaultValue === undefined || out.defaultValue === null || typeof out.defaultValue === "object") out.defaultValue = "";
      out.options = Array.isArray(out.options) ? out.options.map(String) : [];
      out.connection = typeof out.connection === "string" ? out.connection : "";
      if (!ResourceApiAdapter.OPTION_TYPES.includes(out.type) || !Array.isArray(out.colors)) delete out.colors; else out.colors = out.colors.map((c) => (typeof c === "string" ? c : ""));
      if (out.multiple === true && out.type === "dropdown") out.multiple = true; else delete out.multiple;
      if (typeof out.description === "string" && out.description.trim()) out.description = out.description.trim().slice(0, 500); else delete out.description;
      if (!(typeof out.width === "number" && Number.isFinite(out.width) && out.width >= 0 && out.width <= 5000)) delete out.width;
      // Always present (null = none) when the server supports it, so clearing them is sent and a server copy without them
      // compares equal to a column without them.
      if (this.columnSettings === true) out.settings = c.settings && typeof c.settings === "object" && !Array.isArray(c.settings) && Object.keys(c.settings).length ? resourceClone(c.settings) : null;
      return out;
    });
  }
  static groupNames(groups) { return [...new Set((groups || []).map((g) => String(g).trim()).filter(Boolean))]; }
  // A view's state: everything but its identity, its name and who may see it (personal / createdBy are fields of their own).
  static viewState(view) { const { id, name, personal, createdBy, ...state } = view; return resourceClone(state); }
  // personal is always sent (true or false): the server keeps a stored flag only when a client leaves it out (older pages).
  static viewPayload(v, id) { return { ...(id ? { id } : {}), name: v.name, state: ResourceApiAdapter.viewState(v), personal: v.personal === true }; }
  async createBoard(workspaceId, b, reconcile) {
    const body = {
      name: String(b.name || "").trim() || "Untitled board", description: b.description || "", icon: typeof b.icon === "string" && b.icon ? b.icon.trim().slice(0, 40) : "D",
      archived: Boolean(b.archived), manualOrder: Boolean(b.manualOrder), columns: this.columnsPayload(b.columns),
      groups: ResourceApiAdapter.groupNames(b.groups).map((name) => ({ name })),
      savedViews: (b.savedViews || []).map((v) => ResourceApiAdapter.viewPayload(v))
    };
    const { board } = await this.columnsRequest("POST", `/workspaces/${workspaceId}/boards`, body, { kind: "boards" }).catch((error) => { if (ResourceApiAdapter.uncertainCreate(error)) { this.uncertainIds.set(String(b.id), "board"); error.unconfirmedCreate = true; error.unconfirmedKind = "board"; } throw error; });
    this.boards.set(board.id, this.boardFrom(board, { load: { state: "full", cursor: null, activity: [], recordActivity: {} }, recordCount: 0 }));
    this.alias(b.id, board.id, reconcile);
    reconcile.replaceBoard(board.id, { publicId: board.publicId ?? null }); // its own number: a duplicate never keeps its source's
    (b.savedViews || []).forEach((v, i) => this.alias(v.id, board.savedViews[i].id, reconcile));
    b.id = board.id;
    if ((b.records || []).length) {
      await this.ensureGroups(b, reconcile);
      const s = this.boards.get(board.id);
      const prep = this.recordPrep(s);
      this.boardSeeds.set(board.id, new Set(b.records.map((row) => String(row.id))));
      await this.createRecords(board.id, b.records.map((row, i) => ({ row, ...this.recordFields(row, null, prep).full, position: (i + 1) * 1000 })), reconcile);
      this.boardSeeds.delete(board.id);
    }
  }
  async moveBoard(boardId, workspaceId) {
    const s = this.boards.get(boardId);
    const { board } = await this.request("POST", `/boards/${boardId}/move`, { expectedVersion: s.version, workspaceId }, { kind: "board", id: boardId });
    this.boards.set(boardId, this.boardFrom(board));
  }
  async patchBoard(boardId, set) {
    const s = this.boards.get(boardId);
    const { board } = await this.columnsRequest("PATCH", `/boards/${boardId}`, { expectedVersion: s.version, ...set }, { kind: "board", id: boardId });
    this.boards.set(boardId, this.boardFrom(board));
    return this.boards.get(boardId);
  }
  // Change type, checked first on the server (?dryRun=true): counts for EVERY record of the board, not only the loaded
  // rows. Nothing changes. Resolves { refused, legacy, affected, ...StorageError.conversionDetails }; a server that
  // answers the check itself with CONVERSION_REFUSED gives refused:true with its counts. Other failures reject.
  async previewColumnType(boardId, key, type, { multiple = false } = {}) {
    const id = this.resolve(boardId), s = this.boards.get(id);
    if (!s) throw new StorageError(StorageError.CODES.NOT_FOUND, "This board no longer exists. Reload to see the latest data.");
    let body;
    try { body = await this.request("POST", `/boards/${id}/columns/${encodeURIComponent(key)}/type?dryRun=true`, { expectedVersion: s.version, type, multiple: Boolean(multiple) }); }
    catch (error) {
      if (error instanceof StorageError && error.code === StorageError.CODES.CONVERSION_REFUSED) return { refused: true, legacy: false, affected: null, ...(error.details || StorageError.conversionDetails(null)) };
      throw error;
    }
    // The dry run's previewToken goes with the real change, so the server refuses it (PREVIEW_STALE) if the column's
    // values changed after this check. Only sent when the server gave one (an older server would refuse the field).
    const token = typeof body?.previewToken === "string" && /^[0-9a-f]{32}$/.test(body.previewToken) ? body.previewToken : null;
    const tokenKey = `${id}|${key}|${type}|${Boolean(multiple)}`;
    this.previewTokens ??= new Map();
    if (token) this.previewTokens.set(tokenKey, { token, at: Date.now() }); else this.previewTokens.delete(tokenKey);
    return ResourceApiAdapter.conversionImpact(body);
  }
  // The token of a recent dry run for this exact change (used once).
  takePreviewToken(boardId, key, type, multiple) {
    const tokenKey = `${boardId}|${key}|${type}|${Boolean(multiple)}`, entry = this.previewTokens?.get(tokenKey);
    this.previewTokens?.delete(tokenKey);
    return entry && Date.now() - entry.at < 10 * 60 * 1000 ? entry.token : null;
  }
  // A dry-run answer → one shape. The full contract has total / populated / convertible / incompatible / lossy; an older
  // server answers only { affected } (values it would clear): `legacy` then keeps today's confirm, with that whole-board count.
  static conversionImpact(body) {
    const src = body && typeof body === "object" ? (body.impact && typeof body.impact === "object" ? body.impact : body.details && typeof body.details === "object" ? body.details : body) : {};
    const details = StorageError.conversionDetails(src);
    const full = ["total", "populated", "convertible", "incompatible"].some((k) => Number.isFinite(Number(src[k])) && src[k] !== null && src[k] !== "");
    const affected = Number.isFinite(Number(src.affected ?? body?.affected)) ? Math.max(0, Math.floor(Number(src.affected ?? body?.affected))) : null;
    const explicit = [src.refused, src.wouldRefuse, body?.refused, body?.wouldRefuse].some((v) => v === true) || src.allowed === false || body?.allowed === false;
    const refused = explicit || Boolean(details.reason) || (full && (details.incompatible > 0 || details.lossyTotal > 0));
    return { ...details, refused, legacy: !full && !explicit && !details.reason, affected };
  }
  // Column and group changes that rewrite records go to their own endpoints (one server transaction each).
  async schemaCall(method, boardId, path, body) {
    const s = this.boards.get(boardId);
    const sep = path.includes("?") ? "&" : "?";
    const url = method === "DELETE" ? `/boards/${boardId}${path}${sep}expectedVersion=${s.version}` : `/boards/${boardId}${path}`;
    let result;
    try { result = await this.columnsRequest(method, url, method === "DELETE" ? undefined : { expectedVersion: s.version, ...body }, { kind: "board", id: boardId }); }
    catch (error) {
      // PE-1: sent, but no answer (a slow server on a large board): the board is read to see whether the server did it.
      // m7: a new column answered by any 5xx (also the app's own JSON 503 / 500) may have been saved too.
      const adding = method === "POST" && path === "/columns";
      if (adding) ResourceApiAdapter.uncertainCreate(error);
      const board = error?.unconfirmed ? await this.confirmSchema(boardId, s, method, path, body) : null;
      if (!board) { if (adding && error?.unconfirmed) error.unconfirmedKind ||= "column"; throw error; }
      result = { board };
    }
    // Done on the server: if this save fails later, the board is still given this change (sync, ResourceReconcile.keepSchema).
    if (this.syncSchema) {
      const key = decodeURIComponent(path.split("?")[0].split("/")[2] || ""), nameOf = (gid) => s.groups.find((g) => String(g.id) === String(gid))?.name;
      const step = path.startsWith("/groups/") ? { group: nameOf(key), moveTo: nameOf(new URLSearchParams(path.split("?")[1] || "").get("moveTo")) ?? "" }
        : method === "POST" && path === "/columns" ? { add: body?.column?.key }
        : method === "DELETE" ? { del: key } : { col: key, before: resourceClone(s.columns.find((c) => c.key === key)) ?? null };
      (this.syncSchema.get(boardId) || this.syncSchema.set(boardId, []).get(boardId)).push(step);
    }
    // A type change the server's conversion engine took over (202 { conversion }): the column is now locked and converts in
    // the background, so the board is read again and the app follows the conversion (ConversionPanel).
    if (!result?.board && result?.conversion) {
      this.boards.set(boardId, this.boardFrom((await this.request("GET", `/boards/${boardId}`, undefined, { kind: "board", id: boardId })).board));
      window.dispatchEvent?.(new CustomEvent("jarc-column-converting", { detail: { boardId } }));
      return result;
    }
    this.boards.set(boardId, this.boardFrom(result.board));
    return result;
  }
  // m7: a CREATE answered by any 5xx — also the app's own JSON 503 / 500, which can follow a database write that committed
  // (db/errors.js: a network error or timeout after the write) — may have been saved: it is treated as unconfirmed like a timeout.
  // Returns whether the error is (now) unconfirmed. Edits keep their classification (their versions protect a re-send).
  static uncertainCreate(error) {
    if (!error || typeof error !== "object") return false;
    if (!error.unconfirmed && Number(error.cause?.status) >= 500) {
      error.unconfirmed = true;
      error.message = "The JARC server reported an error after receiving this, so JARC can't tell whether it was created.";
    }
    return Boolean(error.unconfirmed);
  }
  // PE-1: a column change sent without an answer. Returns the server's board when it shows that exactly this change was made (the
  // version moved on by one, and an added column is there / a deleted one gone / a converted one has its new type), else null
  // (not done yet, done along with someone else's change, or the board can't be read): the save then fails as unconfirmed, and a
  // later attempt carries the old version, so the server refuses it (409) rather than doing it twice.
  async confirmSchema(boardId, before, method, path, body) {
    let board;
    try { ({ board } = await this.request("GET", `/boards/${boardId}`)); } catch { return null; }
    if (!board || !Array.isArray(board.columns) || board.version !== before.version + 1) return null;
    const parts = path.split("?")[0].split("/"), key = decodeURIComponent(parts[2] || ""), column = board.columns.find((c) => c.key === (parts.length === 2 ? body?.column?.key : key));
    if (method === "POST" && path === "/columns") return column ? board : null;
    if (method === "DELETE" && parts[1] === "columns" && parts.length === 3) return column ? null : board;
    if (method === "POST" && parts[1] === "columns" && parts[3] === "type") return column && column.type === body?.type && Boolean(column.multiple) === Boolean(body?.multiple) ? board : null;
    return null;
  }
  // The re-read after the server rewrote a board's records (column / group change). Until it succeeds the board owes it (a
  // failed one is done again by the board's next save, syncBoard), so no save compares with or sends the old versions.
  async rereadOwed(boardId, guard) {
    const before = this.owedReads.get(boardId);
    const owed = { keys: new Set([...(before?.keys || []), ...guard.keys]), groups: Boolean(before?.groups || guard.groups) };
    this.owedReads.set(boardId, owed);
    await this.refreshBoardRecords(boardId, { guard: owed });
    this.owedReads.delete(boardId);
  }
  forgetBoard(boardId) { for (const r of this.boardRecords(boardId)) this.records.delete(r.id); this.boards.delete(boardId); }
  async deleteBoard(id) {
    const s = this.boards.get(id);
    try { await this.request("DELETE", `/boards/${id}?expectedVersion=${s.version}`, undefined, { kind: "board", id }); }
    catch (error) { if (error.code !== StorageError.CODES.NOT_FOUND) throw error; }
    this.forgetBoard(id);
  }
  static effectiveOptions(column) { return column.options?.length ? [...column.options] : [...(ResourceApiAdapter.FALLBACK_OPTIONS[column.type] || [])]; }

  async syncBoard(b, change, reconcile, deletions) {
    const id = b.id;
    const hinted = String(this.resolve(change.boardId)) === String(id);
    let s = this.boards.get(id);
    const targetColumns = this.columnsPayload(b.columns);
    const targetKeys = new Set(targetColumns.map((c) => c.key));
    // A re-read an earlier save owed this board (it failed after the server rewrote records): done first, so the copies here
    // have the server's versions and values again before anything is compared or sent.
    const owed = this.owedReads.get(id);
    let rewrote = Boolean(owed);
    const rewritten = new Set(owed?.keys || []); // column keys whose values the server rewrote (refreshBoardRecords guard)
    // 1. Columns removed → DELETE column (server removes their values).
    for (const column of [...s.columns]) {
      if (targetKeys.has(column.key)) continue;
      const groupKey = ResourceApiAdapter.groupKey(this.boards.get(id).columns);
      await this.schemaCall("DELETE", id, `/columns/${encodeURIComponent(column.key)}`);
      for (const r of this.boardRecords(id)) { if (column.key === groupKey) r.groupId = null; else delete r.values[column.key]; }
    }
    // 2. Type changes → server converts values with the app's rules.
    for (const column of targetColumns) {
      const current = this.boards.get(id).columns.find((c) => c.key === column.key);
      const modeChange = current && current.type === "dropdown" && column.type === "dropdown" && Boolean(current.multiple) !== Boolean(column.multiple);
      if (current && (current.type !== column.type || modeChange)) {
        const previewToken = this.takePreviewToken(id, column.key, column.type, Boolean(column.multiple));
        await this.schemaCall("POST", id, `/columns/${encodeURIComponent(column.key)}/type`, { type: column.type, multiple: Boolean(column.multiple), ...(previewToken ? { previewToken } : {}) });
        rewrote = true; rewritten.add(column.key);
      }
    }
    // 3. Options renamed or removed → server rewrites the values that used them.
    for (const column of targetColumns) {
      const current = this.boards.get(id).columns.find((c) => c.key === column.key);
      if (!current || current.type !== column.type || !ResourceApiAdapter.OPTION_TYPES.includes(column.type)) continue;
      const before = ResourceApiAdapter.effectiveOptions(current), after = column.options;
      if (!after.length || before.every((o) => after.includes(o))) continue;
      const items = hinted && change.columnKey === column.key && Array.isArray(change.optionItems)
        ? change.optionItems
        : after.map((o) => ({ from: before.includes(o) ? o : null, to: o }));
      await this.schemaCall("PUT", id, `/columns/${encodeURIComponent(column.key)}/options`, { items });
      rewrote = true; rewritten.add(column.key);
    }
    // 4. New columns → server fills existing records (default value, or a copy when duplicating).
    for (const [index, column] of targetColumns.entries()) {
      const current = this.boards.get(id);
      if (current.columns.some((c) => c.key === column.key)) continue;
      const body = { column, index: Math.max(1, Math.min(index, current.columns.length)) };
      if (hinted && change.columnKey === column.key && change.copyFrom && current.columns.some((c) => c.key === change.copyFrom)) body.copyFrom = change.copyFrom;
      await this.schemaCall("POST", id, "/columns", body);
      rewrote = true; rewritten.add(column.key);
    }
    if (rewrote) await this.rereadOwed(id, { keys: rewritten, groups: Boolean(owed?.groups) });
    s = this.boards.get(id);

    // 5. Groups. A deleted group moves its records server-side; renames keep the group ID.
    const hint = hinted ? change.group : null;
    if (hint?.remove) {
      const doomed = s.groups.find((g) => g.name === hint.remove);
      if (doomed && !ResourceApiAdapter.groupNames(b.groups).includes(hint.remove)) {
        const moveTo = s.groups.find((g) => g.name === hint.moveTo && g.id !== doomed.id);
        await this.schemaCall("DELETE", id, `/groups/${doomed.id}?moveTo=${moveTo ? moveTo.id : "none"}`);
        // The server moved the group's records (new versions): refresh them so a following change or deletion of those
        // records (e.g. deleting a group together with its records) sends current versions.
        const groupKey = ResourceApiAdapter.groupKey(s.columns);
        await this.rereadOwed(id, { keys: new Set(groupKey ? [groupKey] : []), groups: true });
        s = this.boards.get(id);
      }
    }
    const names = await this.ensureGroups(b, reconcile, { dryRun: true });
    // Colour and archived state come from the model's groupMeta (by name); unknown names keep the server's values.
    const meta = (name) => { const m = b.groupMeta?.[name]; if (!m) return {}; return { ...(typeof m.color === "string" ? { color: m.color } : {}), ...(m.archived !== undefined ? { archived: Boolean(m.archived) } : {}) }; };
    const desired = names.map((name) => {
      const same = s.groups.find((g) => g.name === name);
      if (same) return { ...same, ...meta(name) };
      if (hint?.to === name && hint.from && !names.includes(hint.from)) { const old = s.groups.find((g) => g.name === hint.from); if (old) return { ...old, name, ...meta(name) }; }
      return { name, ...meta(name) };
    });
    const removed = s.groups.filter((g) => !desired.some((d) => d.id === g.id));
    const phase1 = [...desired, ...removed]; // removed groups stay until their records have moved
    const groupsPayload = (list) => list.map((g) => ({ ...(g.id ? { id: g.id } : {}), name: g.name, color: g.color ?? "", archived: Boolean(g.archived) }));
    const comparable = (list) => list.map((g) => ({ id: g.id ?? null, name: g.name, color: g.color ?? "", archived: Boolean(g.archived) }));

    // 6. Board fields, column settings, groups and saved views in one versioned PATCH.
    const set = {};
    const simple = { name: String(b.name ?? "").trim(), description: b.description ?? "", icon: typeof b.icon === "string" ? b.icon.trim().slice(0, 40) : undefined, archived: Boolean(b.archived), manualOrder: Boolean(b.manualOrder) };
    for (const [field, value] of Object.entries(simple)) if (value !== undefined && value !== s[field]) set[field] = value;
    if (set.name === "") delete set.name; // the server requires a name; the model never saves an empty one
    const serverColumns = this.columnsPayload(s.columns);
    if (!resourceSame(targetColumns, serverColumns)) set.columns = targetColumns;
    if (!resourceSame(comparable(phase1), comparable(s.groups))) set.groups = groupsPayload(phase1);
    const knownViews = new Set(s.savedViews.map((v) => v.id));
    const views = (b.savedViews || []).map((v) => ResourceApiAdapter.viewPayload(v, knownViews.has(v.id) ? v.id : null));
    if (!resourceSame(views, s.savedViews.map((v) => ({ id: v.id, name: v.name, state: v.state, personal: v.personal === true })))) set.savedViews = views;
    if (Object.keys(set).length) {
      s = await this.patchBoard(id, set);
      if (set.savedViews) (b.savedViews || []).forEach((v, i) => { if (!knownViews.has(v.id) && s.savedViews[i]) this.alias(v.id, s.savedViews[i].id, reconcile); });
    }
    for (const name of names) if (!ResourceApiAdapter.groupNames(b.groups).includes(name)) reconcile.addGroup(id, name);

    // 7. Records.
    await this.syncRecords(b, change, reconcile, deletions);

    // 8. Remove groups that are no longer wanted, now that their records have moved.
    s = this.boards.get(id);
    if (removed.length) {
      const remaining = s.groups.filter((g) => !removed.some((r) => r.id === g.id));
      if (remaining.length !== s.groups.length) await this.patchBoard(id, { groups: groupsPayload(remaining) });
    }
  }

  // Group names the board needs: its own list plus any name a record uses that isn't listed yet.
  async ensureGroups(b, reconcile, { dryRun = false } = {}) {
    const s = this.boards.get(b.id);
    const names = ResourceApiAdapter.groupNames(b.groups);
    const groupKey = s ? ResourceApiAdapter.groupKey(s.columns) : ResourceApiAdapter.groupKey(b.columns || []);
    for (const row of b.records || []) { const name = String((groupKey ? row[groupKey] : row["@group"]) ?? "").trim(); if (name && !names.includes(name)) names.push(name); }
    if (dryRun || !s) return names;
    const missing = names.filter((n) => !s.groups.some((g) => g.name === n));
    if (missing.length) {
      await this.patchBoard(b.id, { groups: [...s.groups.map((g) => ({ id: g.id, name: g.name, color: g.color ?? "", archived: Boolean(g.archived) })), ...missing.map((name) => ({ name }))] });
      for (const name of missing) if (!ResourceApiAdapter.groupNames(b.groups).includes(name)) reconcile.addGroup(b.id, name);
    }
    return names;
  }

  // ---- Records
  recordPrep(s) {
    const groupKey = ResourceApiAdapter.groupKey(s.columns);
    return { groupKey, columns: s.columns.filter((c) => c.key !== groupKey), groupIds: new Map(s.groups.map((g) => [g.name, g.id])) };
  }
  static isMulti(column) { return column.type === "owner" || column.type === "connect" || (column.type === "dropdown" && column.multiple === true); }
  static coerce(column, value) {
    if (value === null) return null;
    if (ResourceApiAdapter.isMulti(column)) return [...new Set((Array.isArray(value) ? value : [value]).map((v) => String(v ?? "").trim()).filter((v) => v && v !== "Unassigned"))];
    if (column.type === "checkbox") return typeof value === "boolean" ? value : ["true", "yes", "1"].includes(String(value).trim().toLowerCase());
    if (column.type === "number" && typeof value === "number") return value;
    return String(value);
  }
  // { full } is the complete payload for a new record; { diff } only what differs from the server copy.
  recordFields(row, current, { groupKey, columns, groupIds }) {
    const values = {}, changed = {};
    for (const column of columns) {
      if (row[column.key] === undefined || column.type === "mirror") continue; // mirror cells are read-only: worked out by the server
      const value = ResourceApiAdapter.coerce(column, row[column.key]);
      // Connect switched off: an empty Connect cell over an empty / missing stored one is left out (see features()).
      if (column.type === "connect" && this.connectWrites === false && Array.isArray(value) && !value.length && !(Array.isArray(current?.values?.[column.key]) && current.values[column.key].length)) continue;
      values[column.key] = value;
      // A cell holding exactly the server's value is unchanged, even if this browser's column definition would write it in
      // another form (a value merged from a column conversion, mergeServerCells, while the old type is still shown here).
      if (current && resourceSame(row[column.key], current.values[column.key])) continue;
      if (!current || !resourceSame(value, current.values[column.key] ?? (Array.isArray(value) ? undefined : current.values[column.key]))) changed[column.key] = value;
    }
    const full = { values, archived: Boolean(row.archived), pinned: Boolean(row.pinned) };
    const diff = {};
    if (Object.keys(changed).length) diff.values = changed;
    if (groupKey || row["@group"] !== undefined) {
      const name = String((groupKey ? row[groupKey] : row["@group"]) ?? "").trim();
      full.groupId = name ? groupIds.get(name) ?? null : null;
      if (current && full.groupId !== (current.groupId ?? null)) diff.groupId = full.groupId;
    }
    if (current && full.archived !== current.archived) diff.archived = full.archived;
    if (current && full.pinned !== current.pinned) diff.pinned = full.pinned;
    return { full, diff };
  }
  async syncRecords(b, change, reconcile, deletions) {
    const s = this.boards.get(b.id);
    const existing = new Map(this.boardRecords(b.id).map((r) => [r.id, r]));
    if (!existing.size && !(b.records || []).length) return;
    const prep = this.recordPrep(s);
    const order = (b.records || []).map((r) => String(r.id)), present = new Set(order);
    // Records that reached this adapter after this save's state was taken (a page loaded meanwhile, a server view's page, a form's
    // new record) were never in that state: missing from it doesn't mean removed. Never deleted, never refused; left as they are.
    const mark = this.syncMark, inState = (r) => mark === null || (this.recordAddedAt.get(String(r.id)) ?? 0) <= mark;
    const gone = [...existing.values()].filter((r) => !present.has(r.id) && inState(r));
    if (gone.length && !ResourceApiAdapter.DELETE_OPS.records.includes(change.op)) throw this.blocked();
    const positions = resourcePositions(order, (id) => existing.get(id)?.position);
    const creates = [], updates = [];
    for (const row of b.records || []) {
      const key = String(row.id), current = existing.get(key);
      const { full, diff } = this.recordFields(row, current, prep);
      // A record the board showed that someone else deleted or moved meanwhile (found by a re-read, this save's or an earlier
      // one's, e.g. back in an undo step): not created again; the board lets go of it, as a live update would.
      if (!current && this.vanishedIds.has(key)) { reconcile.removeRecord(b.id, key); continue; }
      // PE-1: a new record whose earlier create got no answer: possibly created already, so never sent again (no duplicate). The
      // board lets go of it; the server's copy, if any, comes with the next read of the board (live update / re-check).
      // Only on the board that create was sent to: the same ID created on another board is another record (Undo of a delete there).
      if (!current && this.uncertainIds.has(key) && String(this.uncertainIds.get(key)) === String(b.id)) { reconcile.removeRecord(b.id, key); continue; }
      if (!current) { creates.push({ row, ...full, position: positions.get(key) ?? 0 }); continue; }
      // A record the re-read kept at the board's version (someone else changed it too): nothing of this save's own column / group
      // rewrite is sent for it (the server already wrote those); the live update brings the record.
      // The copy here takes the board's values for those, so later saves don't send them either (until the record is read again).
      const kept = this.syncKept?.get(key);
      if (kept) {
        for (const k of kept.keys) { if (diff.values) delete diff.values[k]; if (full.values[k] !== undefined) current.values[k] = resourceClone(full.values[k]); }
        if (diff.values && !Object.keys(diff.values).length) delete diff.values;
        if (kept.groups) { delete diff.groupId; if (full.groupId !== undefined) current.groupId = full.groupId; }
        this.records.set(key, current); // changed here: the board's saved copy (BoardCache) is written again
      }
      if (positions.has(key)) diff.position = positions.get(key);
      if (Object.keys(diff).length) updates.push({ id: key, expectedVersion: current.version, ...diff });
    }
    // Connect on: rows that arrive here from the move's source board are moved by the server (one transaction that keeps their
    // links), not copied + deleted. Their group / position here follow as a normal update of the new records.
    if (this.serverMoved && change.op === "moveRecord" && String(this.resolve(change.targetBoardId)) === String(b.id)) {
      const sourceId = String(this.resolve(change.boardId));
      const moving = creates.filter((c) => String(this.records.get(String(c.row.id))?.boardId) === sourceId);
      if (moving.length) {
        await this.moveRecords(sourceId, b.id, moving.map((c) => ({ id: String(c.row.id), expectedVersion: this.records.get(String(c.row.id)).version, groupId: c.groupId })), reconcile);
        for (const c of moving) {
          const current = this.records.get(String(this.resolve(c.row.id)));
          creates.splice(creates.indexOf(c), 1);
          if (!current) continue;
          const { diff } = this.recordFields(c.row, current, prep), place = {};
          if (diff.groupId !== undefined) place.groupId = diff.groupId;
          if (positions.has(String(c.row.id)) && positions.get(String(c.row.id)) !== current.position) place.position = positions.get(String(c.row.id));
          if (Object.keys(place).length) updates.push({ id: current.id, expectedVersion: current.version, ...place });
        }
      }
    }
    if (creates.length) await this.createRecords(b.id, creates, reconcile);
    if (updates.length) await this.updateRecords(b.id, updates, reconcile);
    deletions.push(...gone.map((r) => ({ boardId: b.id, id: r.id, expectedVersion: r.version })));
  }
  // A write response's droppedLinks ({ connectKey: n }): stored links to records that no longer exist (deleted or moved) were
  // removed by the server. Reported once per response through onDroppedLinks(total) (AppController shows a notice).
  noteDropped(response) {
    const dropped = response && typeof response === "object" ? response.droppedLinks : null;
    if (!dropped || typeof dropped !== "object") return;
    const total = Object.values(dropped).reduce((n, v) => n + (Number.isInteger(v) && v > 0 ? v : 0), 0);
    if (total > 0) { try { this.onDroppedLinks?.(total); } catch { /* a notice never fails a save */ } }
  }
  // A move response's movedTogetherLinks ({ connectKey: n }, review 32 M-1): links between records moved together, in a column that
  // links the source board, can't be kept (the records left that board). Reported through onMovedTogetherLinks(total).
  noteMovedTogether(response) {
    const together = response && typeof response === "object" ? response.movedTogetherLinks : null;
    if (!together || typeof together !== "object") return;
    const total = Object.values(together).reduce((n, v) => n + (Number.isInteger(v) && v > 0 ? v : 0), 0);
    if (total > 0) { try { this.onMovedTogetherLinks?.(total); } catch { /* a notice never fails a save */ } }
  }
  // A delete / move response's linksRemoved (Connect on): links from other records to the removed IDs that the server took out,
  // counted only on boards this person can view (a count, never names or IDs). Reported through onLinksRemoved(n).
  noteLinksRemoved(response) {
    const n = response && typeof response === "object" ? response.linksRemoved : 0;
    if (Number.isInteger(n) && n > 0) { try { this.onLinksRemoved?.(n); } catch { /* a notice never fails a save */ } }
  }
  // Server-side move (Connect on): the records go to the target board in one server transaction (links carried, inbound links
  // to the old IDs cleaned up, new IDs). The model's rows keep their place; their IDs become the new ones (alias).
  async moveRecords(sourceId, targetId, moving, reconcile) {
    const source = this.boards.get(sourceId), target = this.boards.get(targetId);
    const groups = [...new Set(moving.map((m) => m.groupId ?? null))], groupId = groups.length === 1 && groups[0] ? groups[0] : undefined;
    for (let i = 0; i < moving.length; i += ResourceApiAdapter.MOVE_LIMIT) {
      const chunk = moving.slice(i, i + ResourceApiAdapter.MOVE_LIMIT);
      const response = await this.request("POST", `/boards/${sourceId}/records/move`, { targetBoardId: targetId, records: chunk.map((m) => ({ id: m.id, expectedVersion: m.expectedVersion })), ...(groupId ? { groupId } : {}) }, { kind: "records", boardId: sourceId, move: true });
      this.noteDropped(response);
      this.noteMovedTogether(response);
      this.noteLinksRemoved(response);
      const items = new Map((response?.items || []).map((r) => [r.id, r]));
      for (const { from, to } of response?.moved || []) {
        const old = this.records.get(String(from)), copy = items.get(to);
        this.records.delete(String(from));
        if (old && !old.archived && source) source.recordCount = Math.max(0, source.recordCount - 1);
        if (copy) { this.records.set(copy.id, this.recordFrom(copy)); this.keepRecordKnown(copy.id); if (!copy.archived && target) target.recordCount += 1; }
        this.alias(from, to, reconcile);
        this.serverMoved?.add(String(from));
      }
    }
  }
  // The board a record is on here when it isn't `boardId` and the state being saved (syncTarget) no longer has it there; else null.
  leavingBoard(id, boardId) {
    const r = this.records.get(String(id)); if (!r || String(r.boardId) === String(boardId) || !this.syncTarget) return null;
    let kept = (this.syncKeptIds ||= new Map()).get(String(r.boardId));
    if (!kept) { kept = new Set(); for (const w of this.syncTarget) for (const b of w.boards || []) if (String(b.id) === String(r.boardId)) for (const row of b.records || []) kept.add(String(row.id)); this.syncKeptIds.set(String(r.boardId), kept); }
    return kept.has(String(id)) ? null : r.boardId;
  }
  async createRecords(boardId, items, reconcile) {
    const board = this.boards.get(boardId);
    for (let i = 0; i < items.length; i += ResourceApiAdapter.BATCH_LIMIT) {
      const chunk = items.slice(i, i + ResourceApiAdapter.BATCH_LIMIT);
      const body = chunk.map(({ values, groupId, archived, pinned, position }) => ({ values, ...(groupId !== undefined ? { groupId } : {}), archived, pinned, position }));
      let response;
      try {
        response = chunk.length === 1
          ? await this.request("POST", `/boards/${boardId}/records`, body[0], { kind: "boards" })
          : await this.request("POST", `/boards/${boardId}/records/batch`, { records: body }, { kind: "boards" });
      } catch (error) {
        // PE-1: sent, but no answer: these records may exist on the server now. Never created again (syncRecords).
        if (ResourceApiAdapter.uncertainCreate(error)) { for (const { row } of chunk) this.uncertainIds.set(String(row.id), boardId); error.unconfirmedCreate = true; error.unconfirmedKind ||= "record"; }
        throw error;
      }
      this.noteDropped(response);
      const created = chunk.length === 1 ? [response.record] : response.items;
      const copied = chunk.map(({ row }) => this.records.has(String(row.id))); // the record is still on another board (a move or its undo; a duplicated board's rows)
      // A move's copy (also when the move is undone or redone, sent as replaceAll): the record is on another board here, and the state
      // being saved no longer has it there. A duplicated board's rows stay on their board: new records like any other.
      const home = chunk.map(({ row }) => this.leavingBoard(row.id, boardId));
      created.forEach((record, n) => { this.records.set(record.id, this.recordFrom(record)); this.keepRecordKnown(record.id); this.alias(chunk[n].row.id, record.id, reconcile); if (this.syncMove || home[n] !== null) this.syncCreated?.push({ boardId, id: record.id, expectedVersion: record.version, from: chunk[n].row.id, copy: home[n] !== null, home: home[n] }); else if (!copied[n]) this.syncStored?.push({ boardId, id: record.id }); });
      if (this.syncCopyWrites != null && (this.syncMove || home.every((h) => h !== null))) this.syncCopyWrites += 1;
      board.recordCount += created.filter((r) => !r.archived).length;
    }
  }
  async updateRecords(boardId, updates, reconcile = null) {
    const sent = new Map(updates.map((u) => [String(u.id), u]));
    const adopt = (record) => { this.mergeServerCells(boardId, this.records.get(record.id), record, sent.get(String(record.id)), reconcile); this.records.set(record.id, this.recordFrom(record)); };
    if (updates.length === 1) {
      const { id, ...body } = updates[0];
      const response = await this.request("PATCH", `/records/${id}`, body, { kind: "record", id, boardId });
      this.noteDropped(response);
      adopt(response.record);
      return;
    }
    for (let i = 0; i < updates.length; i += ResourceApiAdapter.BATCH_LIMIT) {
      const response = await this.request("PATCH", `/boards/${boardId}/records`, { items: updates.slice(i, i + ResourceApiAdapter.BATCH_LIMIT) }, { kind: "records", boardId });
      this.noteDropped(response);
      for (const record of response.items) adopt(record);
    }
  }
  // A saved record whose server copy also changed cells this save didn't send (only a column conversion can: any other
  // change since our copy is a 409): those cells go into the model too, where it still shows our old copy's value.
  mergeServerCells(boardId, before, record, update, reconcile) {
    if (!reconcile || !before || !update) return;
    const sentKeys = new Set(Object.keys(update.values || {}));
    const keys = new Set([...Object.keys(before.values || {}), ...Object.keys(record.values || {})]);
    const cells = [...keys].filter((k) => !sentKeys.has(k) && !resourceSame(before.values?.[k], record.values?.[k])).map((key) => ({ key, from: resourceClone(before.values?.[key]), to: resourceClone(record.values?.[key]) }));
    if (cells.length) reconcile.mergeCells(boardId, record.id, cells);
  }
  async deleteRecords(boardId, list) {
    const board = this.boards.get(boardId);
    // mine: records this request deleted itself. One someone else had already deleted (a 404; in a batch, the server skips it and
    // only counts it, alreadyDeleted) is not this tab's delete: their live update still clears undo. A batch that skipped any marks
    // none of its records, as the server doesn't say which.
    // In a save that stored a move's copy, each request's records leave this copy as soon as it is answered: when a later part fails,
    // the adapter still knows which originals are gone (a move never takes back the copy of one that was removed: settleCopies). In
    // any other save they leave it only once every part was answered, so a failed delete changes nothing here.
    // Counted as deleted here (mine) only once the whole save succeeded (sync): a save that fails later is rolled back and shows these
    // rows again, and their live update must then take them off the board.
    const eager = Boolean(this.syncCreated?.some((c) => c.copy)), later = [];
    const done = (part, mine, now = eager) => { if (!now) { later.push([part, mine]); return; } for (const { id } of part) { const r = this.records.get(id); if (r && !r.archived && board) board.recordCount = Math.max(0, board.recordCount - 1); this.records.delete(id); if (mine) (this.syncDeleted ?? this.deletedHere).add(String(id)); } };
    if (list.length === 1) {
      const [{ id, expectedVersion }] = list;
      let mine = true;
      try { this.noteLinksRemoved(await this.request("DELETE", `/records/${id}?expectedVersion=${expectedVersion}`, undefined, { kind: "record", id, boardId })); }
      catch (error) { if (error.code !== StorageError.CODES.NOT_FOUND) throw error; mine = false; } // already gone (someone else deleted it)
      done(list, mine);
    } else {
      for (let i = 0; i < list.length; i += ResourceApiAdapter.BATCH_LIMIT) {
        const chunk = list.slice(i, i + ResourceApiAdapter.BATCH_LIMIT);
        const response = await this.request("POST", `/boards/${boardId}/records/delete`, { records: chunk.map(({ id, expectedVersion }) => ({ id, expectedVersion })) }, { kind: "records", boardId });
        this.noteLinksRemoved(response);
        done(chunk, !(Number(response?.alreadyDeleted) > 0));
      }
    }
    for (const [part, mine] of later) done(part, mine, true);
  }

  // ---- Order of workspaces and boards (positions), sent only for items whose place changed.
  async syncOrder(target) {
    const workspaceMoves = resourcePositions(target.map((w) => String(w.id)), (id) => this.workspaces.get(id)?.position);
    for (const [id, position] of workspaceMoves) await this.patchWorkspace(id, { position });
    for (const w of target) {
      const moves = resourcePositions((w.boards || []).map((b) => String(b.id)), (id) => this.boards.get(id)?.position);
      for (const [id, position] of moves) await this.patchBoard(id, { position });
    }
  }

  // ---- Conflicts: load the latest server copy of what failed, for the model to show.
  async recover(context, reconcile) {
    const gone = (error) => error instanceof StorageError && error.code === StorageError.CODES.NOT_FOUND;
    try {
      if (context.kind === "record") {
        try {
          const { record } = await this.request("GET", `/records/${context.id}`);
          this.records.set(record.id, this.recordFrom(record));
          const board = this.boards.get(record.boardId);
          if (board) { reconcile.replaceRecord(record.boardId, this.modelRow(this.records.get(record.id), board)); this.noteShown([record.id]); }
        } catch (error) {
          if (!gone(error)) throw error;
          // Deleted or moved by someone else: no later save (an undo step, Retry) creates it again (syncRecords).
          this.records.delete(context.id); this.vanishedIds.set(String(context.id), context.boardId); reconcile.removeRecord(context.boardId, context.id);
        }
      } else if (context.kind === "records") {
        if (this.boards.has(context.boardId)) {
          // The board gets the records it shows and those just read (a colleague's new one); records only loaded here and not read
          // again (an export's pages, possibly older versions) stay off the board until a page shows them.
          const readIds = new Set();
          const rows = (await this.refreshBoardRecords(context.boardId, { readIds })).filter((r) => readIds.has(String(r.id)) || this.recordAddedAt.get(String(r.id)) !== Infinity);
          reconcile.replaceBoardRecords(context.boardId, rows); this.noteShown(rows.map((r) => r.id));
        }
      } else if (context.kind === "board") {
        try {
          const { board } = await this.request("GET", `/boards/${context.id}`);
          this.boards.set(board.id, this.boardFrom(board));
          reconcile.replaceBoard(board.id, this.modelBoardFields(this.boards.get(board.id)));
        } catch (error) { if (!gone(error)) throw error; this.forgetBoard(context.id); reconcile.removeBoard(context.id); }
      } else if (context.kind === "workspace") {
        try {
          const { workspace } = await this.request("GET", `/workspaces/${context.id}`);
          this.workspaces.set(workspace.id, this.workspaceFrom(workspace));
          const { boards, ...fields } = this.modelWorkspaces().find((w) => w.id === workspace.id) || {};
          reconcile.replaceWorkspace(workspace.id, fields);
        } catch (error) {
          if (!gone(error)) throw error;
          for (const b of [...this.boards.values()].filter((x) => x.workspaceId === context.id)) this.forgetBoard(b.id);
          this.workspaces.delete(context.id); reconcile.removeWorkspace(context.id);
        }
      }
    } catch { /* the latest copy couldn't be loaded; the model keeps its last saved state */ }
  }
}

window.ResourceApiAdapter = ResourceApiAdapter;
window.ResourceReconcile = ResourceReconcile;
