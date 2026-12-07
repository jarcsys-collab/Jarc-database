// Connect and Mirror columns across boards (domain/board-schema.js):
//   connect  a cell holds the IDs of records on one other board (column.link.boardId). Nothing is copied.
//   mirror   shows a column of the records linked through one of the board's connect columns, worked out on every read and
//            NEVER stored (not in records, links, activity, search or caches; Column System plan 17 §3).
// Every cross-board step is authorised for the person asking, each time, through the request's authorization context
// (auth/authz-context.js, S0-B plan 17 §1): one ctx.boards($in) for every linked board, then ctx.can() in memory. Someone who
// can't see the linked board gets no IDs, names or mirrored values from it (the column is listed as restricted), can't link to
// it, and can't clear its links either.
// Lookups are batched: one query per distinct VISIBLE linked board (not per column), by _id, with only the fields needed.
const { ObjectId } = require("mongodb");
const { ApiError } = require("../middleware/errors");
const { CAP, capabilitiesFor, impliedBoardRole } = require("../auth/capabilities");
const { targetOf, connectsOf, columnVisible, disclosedDeleted } = require("./relation-guard");
const { archivedAmong, archivedLinkError } = require("../relations/record-links");
const { MAX_BOARD_IDS } = require("../auth/authz-context");

// Explicit bounds (plan 17 §2, D-REL-6). A bound that is hit is reported in `partial: { [key]: reason }`, never silently.
// bytes (doc 35 F4, D-35-7): the /related response's JSON size budget; rows past it are left out with partial._rows "payload-limit".
const LIMITS = Object.freeze({ records: 200, perCell: 100, targetBoards: 10, linked: 10000, mirrors: 30, budgetMS: 2000, timeMS: 5000, parallel: 4, writeIds: 10000, bytes: 1000000, listCellBytes: 4000, listItemChars: 300, nameChars: 200 });
// Presentation caps (doc 35 §9 R-F2; owner 2026-12-01): a Mirror LIST cell keeps at most listCellBytes of items (each item at most
// listItemChars), a linked record's name at most nameChars. Display only: applied AFTER every aggregate is worked out from the
// complete per-record resolution; marked per cell in `listTruncated` ({ shown, total, shortened }: total counts only authorized
// items, so "+N more" never counts anything hidden) and per name (`truncated: true`). The full values stay reachable through the
// linked records themselves (the linked-record drawer reads the record). Connect on only (switch off: as in 197f2d9).
const shorten = (text, max) => (text.length > max ? { text: `${text.slice(0, max)}…`, cut: true } : { text, cut: false });
// Backlinks (C3.1-5): at most sourceBoards VISIBLE source boards (= MAX_BOARD_IDS, one inboundRows $in), found among at most
// sourceScan source boards (review 32 M-5).
const BACKLINKS = Object.freeze({ sourceBoards: MAX_BOARD_IDS, sourceScan: 1500 });
const NUMERIC = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;
const HEX = /^[0-9a-f]{24}$/;
const asNumber = (v) => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && NUMERIC.test(v.trim()) ? Number(v) : null);
const present = (v) => (Array.isArray(v) ? v.length > 0 : v !== undefined && v !== null && v !== "" && v !== false);
const has = (o, k) => Boolean(o) && Object.prototype.hasOwnProperty.call(o, k);
const label = (c) => String(c.label || c.key).slice(0, 60);
// Mirror shows that need a type of source column; another source type is flagged (source-type), never silently null. The table is
// shared with configuration-time checks (domain/mirror-sources.js; doc 35 F2, D-35-3).
const { sourceFits, SOURCE_POLICY, STRICT } = require("../domain/mirror-sources");
// D-35-1 (doc 35 F1; doc 25 §20.7 gate G-13): one-way Connect (R7) ships WITHOUT Mirror configuration. While the Connect switch is
// on, a NEW Mirror column, or a change to a Mirror column's type / settings (and turning any column into a Mirror), is refused —
// the prototype rules (no source checks, mirror-of-mirror accepted, `count` of values) never reach production. A CODE constant, not
// an environment variable: Mirror v1 lifts it in its own release. Stored Mirror columns are never touched (they keep reading as
// before) and can still be deleted. With the switch off, checkColumns refuses every new / changed Connect or Mirror column exactly
// as before (197f2d9), so this constant changes nothing there.
const MIRROR_CONFIG_ENABLED = false;
const mirrorRefused = (c) => new ApiError(400, "VALIDATION_ERROR", `"${label(c)}": Mirror columns can't be added or changed yet. Existing Mirror columns keep working.`, { reason: "mirror-not-available", column: String(c?.key ?? "").slice(0, 64) });
// R7 retarget gap: a STORED Mirror that stays unchanged in the final column list but whose Connect column now resolves to another
// board (its link.boardId changed or was added, the Connect column was removed or retyped, or a Connect column appeared under the
// key an orphan Mirror names) → that Mirror, else null. Mirrors deleted in the same request are skipped (deleting stays allowed).
// The API's own validation already refuses most of these on PATCH; this covers stored shapes it no longer accepts. No read.
function redirectedMirror(final, before) {
  const isObj = (c) => Boolean(c) && typeof c === "object" && !Array.isArray(c);
  const prev = new Map(before.filter(isObj).map((c) => [c.key, c])), next = new Map(final.filter(isObj).map((c) => [c.key, c]));
  const target = (cols, m) => { const c = cols.get(m.mirror?.via); return c?.type === "connect" ? String(c.link?.boardId ?? "") : null; };
  for (const p of prev.values()) {
    const n = next.get(p.key);
    if (p.type === "mirror" && n?.type === "mirror" && target(prev, p) !== target(next, n)) return n;
  }
  return null;
}
// Mirror v1 revalidation triggers (doc 35 F2 / F3 / §8.5). A Mirror of the FINAL column list is (re)validated when, compared with
// the stored columns:
//   - it is new (its key isn't stored), or a stored column of another type is converted to a Mirror;
//   - its mirror.via, mirror.column or mirror.show changed (a missing show counts as "list"; label, width, description, visibility
//     and other display fields don't count);
//   - the Connect column it follows now links to another board (link.boardId changed), or is gone / no longer a Connect column,
//     even when the Mirror itself is unchanged.
// Nothing else re-validates a stored Mirror: it keeps reading under the read-time policy exactly as before.
const isObj = (c) => Boolean(c) && typeof c === "object" && !Array.isArray(c);
function mirrorChanges(final, before) {
  const prev = new Map(before.filter(isObj).map((c) => [c.key, c])), next = new Map(final.filter(isObj).map((c) => [c.key, c]));
  const config = (m) => JSON.stringify([m.mirror?.via ?? null, m.mirror?.column ?? null, m.mirror?.show ?? "list"]);
  const viaTarget = (cols, m) => { const c = cols.get(m.mirror?.via); return c?.type === "connect" ? String(c.link?.boardId ?? "") : null; };
  return final.filter((c) => {
    if (!isObj(c) || c.type !== "mirror") return false;
    const p = prev.get(c.key);
    return !p || p.type !== "mirror" || config(p) !== config(c) || viaTarget(prev, p) !== viaTarget(next, c);
  });
}
// Mirror v1 (doc 35 F2): a Mirror whose Connect column links to a board the author can't open (or that is gone). Generic on purpose.
const MIRROR_TARGET_FORBIDDEN = "A Mirror column can only follow a Connect column whose linked board you can open.";
// JARC_MIRROR_COLUMNS (doc 35 §9.3), already validated by config/index.js; null / missing = read.
const SCOPE_MODES = new Set(["read", "off", "workspaces", "on"]);
function scopeOf(option) {
  if (option === null || option === undefined) return Object.freeze({ mode: "read", ids: new Set() });
  if (!SCOPE_MODES.has(option.mode)) throw new Error("RelatedService: mirrorColumns.mode must be read, off, workspaces or on.");
  return Object.freeze({ mode: option.mode, ids: new Set(option.mode === "workspaces" ? (option.workspaceIds || []).map(String) : []) });
}
const unavailableError = () => new ApiError(503, "RELATIONS_UNAVAILABLE", "Connect and Mirror columns are temporarily read-only: their link index isn't ready. Everything else works as usual.");

class RelatedService {
  // relations: { status() → { ok, reason } } from the record link index startup check (relations/record-links.js), or null when
  // that check isn't in use (Connect switched off, or a caller that doesn't run it). ok false → Connect / Mirror fail CLOSED.
  // broken: whether the C3.0-a `broken` state is reported (routes: only while JARC_FEATURE_CONNECT_BOARDS is on; with the switch off a
  // deleted target board reads exactly as before — restricted). Off by default (direct callers), like archived.
  // archived: whether C3.0-b applies (routes: only while JARC_FEATURE_CONNECT_BOARDS is on): no NEW link (cell or column) to an
  // archived board or a board in an archived workspace (400, reason connect-archived, after authorization), and /related lists the
  // Connect columns whose linked board is archived in `archived: [keys]` (existing links read normally). Off (the default for direct
  // callers, and the routes with the switch off): reads and refusals exactly as before, no workspace read.
  // mirrorConfig: Mirror configuration allowed (MIRROR_CONFIG_ENABLED; only test fixtures outside production pass true, through
  // createApp's testOnly option — never an environment variable).
  // mirrorChecks: the Mirror v1 configuration path (doc 35 F2 / F3; checkMirrorConfig). Off by default; only createApp's testOnly
  // option turns it on (refused in production). No environment variable.
  // strictSources: doc 35 D-35-3 PREPARATION ONLY. D-35-3 is NOT decided by the owner, and nothing passes this outside tests of this
  // service (no route, no environment variable, no testOnly key). When true, new or materially changed Mirror configurations (see
  // mirrorChanges) are checked under the STRICT source policy; reads (resolve) and unchanged stored Mirrors keep SOURCE_POLICY.
  // mirrorColumns: JARC_MIRROR_COLUMNS as parsed by config/index.js ({ mode: read | off | workspaces | on, workspaceIds }). Not given
  // (null): read (today's behaviour) — except for a caller that passes mirrorConfig: true itself (only test fixtures do, through
  // createApp's testOnly, refused in production): those keep their meaning, configuration everywhere ("on"; read and on answer every
  // read identically). Relying on the code constant (mirrorConfig not passed) never widens the default, even once it is true.
  // Review of bdfdc9e: whenever configuration is permitted through a scope that was actually GIVEN (on / workspaces from
  // JARC_MIRROR_COLUMNS: server.js always passes config.mirrorColumns), the Mirror v1 checks run (F3 host mirror.configure, the
  // final configuration, the linked board and the source checks): the prototype rules (Files sources, chains, no source checks)
  // can never be what a released code constant turns on. Only the legacy test-fixture fallback above (mirrorConfig: true with no
  // scope, impossible in production) keeps the prototype rules, unless the fixture also asks for mirrorChecks.
  constructor({ repos, access, relations = null, broken = false, archived = false, mirrorConfig, mirrorChecks = false, strictSources = false, mirrorColumns = null }) { this.repos = repos; this.access = access; this.relations = relations; this.brokenState = broken === true; this.archivedState = archived === true; this.mirrorConfig = mirrorConfig === undefined ? MIRROR_CONFIG_ENABLED === true : mirrorConfig === true; this.mirrorChecks = mirrorChecks === true || (mirrorColumns !== null && mirrorColumns !== undefined && this.mirrorConfig && ["on", "workspaces"].includes(mirrorColumns.mode)); this.strictSources = strictSources === true; this.scope = scopeOf(mirrorColumns ?? (mirrorConfig === true ? { mode: "on" } : null)); this.byteBudget = LIMITS.bytes; }

  // D-35-2 (doc 35 §9.3): the effective Mirror CONFIGURATION permission = the code constant MIRROR_CONFIG_ENABLED (this.mirrorConfig;
  // only test fixtures pass true, through createApp's testOnly) AND JARC_MIRROR_COLUMNS allows it (on, or workspaces: in scope).
  // With the constant false no value of the variable enables configuration.
  get configurable() { return this.mirrorConfig && (this.scope.mode === "on" || this.scope.mode === "workspaces"); }
  // workspaces: mode: whether a workspace ID (ObjectId or hex) is listed. Always read from STORED boards, never from the request.
  inScope(workspaceId) { const id = workspaceId ? String(workspaceId) : ""; return HEX.test(id) && this.scope.ids.has(id); }

  // C3.0-b: of these loaded linked boards → Map(board hex → "board" | "workspace") for the archived ones (none while off).
  async archivedOf(boards) {
    if (!this.archivedState) return new Map();
    return archivedAmong(boards.filter(Boolean), this.repos?.workspaces?.collection || null, { maxTimeMS: LIMITS.timeMS });
  }

  // C3.1-5 backlinks (doc 25 §3.1, doc 17 §4 "Backlinks API"): the records that link TO `record` (the caller has record.view on it),
  // for this reader. links: the RecordLinkService (null while the link index isn't ready → { items: [], status: "unavailable" }).
  //   (1) the distinct source boards (recordLinks.to_record, DISTINCT_SCAN), (2) ONE ctx.boards $in → board.view + record.view in
  //   memory: a source board the reader can't open is DROPPED, with no count and no marker (lock only, no count: not even that a
  //   link from a hidden board exists); deleted boards too, (3) the rows from the visible boards only (to_record, ≤ LIMITS.records
  //   + 1: `partial: "limit"` counts only rows the reader may see, so it is no oracle), (4) ONE read per visible source board of
  //   its records (name, archived, the Connect cells): a row counts only if its column is still a live Connect column linking this
  //   record's board AND the source cell holds the ID (cells are the source of truth; orphan / stale rows are skipped).
  // Names only (values.serial): no Mirror values, no recursion. Reads: 1 + memberships + 1 + 1 + B.
  // → { items: [{ boardId, boardName, columnKey, columnLabel, recordId, name, archived }], partial? }
  async backlinks(ctx, record, links) {
    if (this.frozen || !links) return { items: [], status: "unavailable" };
    const toHex = record._id.toHexString(), hostBoard = record.boardId.toHexString();
    const sourceIds = (await links.inboundBoards(record._id, { maxTimeMS: LIMITS.timeMS })).filter((id) => HEX.test(id));
    if (!sourceIds.length) return { items: [] };
    // Review 32 M-5: visibility FIRST, then the cap. The source boards are checked in chunks of MAX_BOARD_IDS (one ctx.boards $in
    // each; one chunk for any real board count) until SOURCE_BOARDS VISIBLE ones are found, so hidden boards can never push a visible
    // one out. More visible boards than that → `partial: "limit"` (counts only visible boards: no oracle). Bounded: at most
    // SOURCE_SCAN source boards are checked (far above the board count; the context's own memo bound is MAX_CONTEXT_BOARDS).
    const visible = new Map();
    let capped = false;
    for (let i = 0; i < Math.min(sourceIds.length, BACKLINKS.sourceScan) && !capped; i += MAX_BOARD_IDS) {
      const chunk = sourceIds.slice(i, Math.min(i + MAX_BOARD_IDS, BACKLINKS.sourceScan));
      const { viewable } = await this.targets(ctx, chunk, { name: 1, columns: 1 });
      for (const id of chunk) {
        const b = viewable(id);
        if (!b || !ctx.can(CAP.RECORD_VIEW, b)) continue;
        const columns = connectsOf(b).filter((c) => targetOf(c) === hostBoard && columnVisible(b, c));
        if (!columns.length) continue;
        if (visible.size >= BACKLINKS.sourceBoards) { capped = true; break; }
        visible.set(id, { board: b, columns: new Map(columns.map((c) => [c.key, c])) });
      }
    }
    if (!visible.size) return { items: [] };
    const rows = await links.inboundRows(record._id, [...visible.keys()], { limit: LIMITS.records + 1, maxTimeMS: LIMITS.timeMS });
    const partial = capped || rows.length > LIMITS.records;
    const bySource = new Map();
    for (const r of rows.slice(0, LIMITS.records)) {
      const b = r.fromBoardId.toHexString(), v = visible.get(b);
      if (!v || !v.columns.has(r.columnKey) || r.toBoardId?.toHexString?.() !== hostBoard) continue;
      if (!bySource.has(b)) bySource.set(b, []);
      bySource.get(b).push(r);
    }
    const items = [];
    const work = [...bySource];
    for (let i = 0; i < work.length; i += LIMITS.parallel) {
      await Promise.all(work.slice(i, i + LIMITS.parallel).map(async ([b, list]) => {
        const v = visible.get(b);
        const fields = { archived: 1, "values.serial": 1, ...Object.fromEntries([...new Set(list.map((r) => r.columnKey))].map((k) => [`values.${k}`, 1])) };
        const docs = new Map((await this.repos.records.findByIds(v.board._id, [...new Set(list.map((r) => r.fromRecordId.toHexString()))].map((id) => new ObjectId(id)), { projection: fields, maxTimeMS: LIMITS.timeMS })).map((d) => [d._id.toHexString(), d]));
        for (const r of list) {
          const d = docs.get(r.fromRecordId.toHexString()), cell = d?.values?.[r.columnKey];
          if (!d || !Array.isArray(cell) || !cell.includes(toHex)) continue;
          const c = v.columns.get(r.columnKey);
          items.push({ boardId: b, boardName: String(v.board.name ?? ""), columnKey: c.key, columnLabel: label(c), recordId: d._id.toHexString(), name: String(d.values?.serial ?? ""), archived: Boolean(d.archived) });
        }
      }));
    }
    items.sort((a, b) => (a.boardId === b.boardId ? (a.columnKey === b.columnKey ? a.recordId.localeCompare(b.recordId) : a.columnKey.localeCompare(b.columnKey)) : a.boardId.localeCompare(b.boardId)));
    return partial ? { items, partial: "limit" } : { items };
  }

  get frozen() { const s = this.relations?.status?.(); return Boolean(s) && s.ok === false; }

  // Owner decision 2026-12-01: of these linked-board IDs, the deleted ones this reader may be told were deleted (the one tombstone
  // read covers every unavailable board, deleted or inaccessible alike: relation-guard.disclosedDeleted). → Set(board hex)
  async disclosed(ctx, ids, loaded, viewable) {
    const candidates = new Set(), missing = new Set();
    for (const t of ids) { if (!t || !HEX.test(t)) continue; if (!loaded.get(t)) missing.add(t); if (!viewable(t)) candidates.add(t); }
    return disclosedDeleted(ctx, candidates, missing);
  }

  // Linked boards by ID, through the context (one $in), with the fields asked for; → { loaded, viewable(hex) → board | null }.
  async targets(ctx, ids, projection) {
    await ctx.visibility();
    const wanted = [...new Set(ids.filter((id) => id && HEX.test(id)))];
    const loaded = wanted.length ? await ctx.boards(wanted, projection) : new Map();
    const viewable = (id) => { const b = id ? loaded.get(id) : null; return b && ctx.can(CAP.BOARD_VIEW, b) ? b : null; };
    return { loaded, viewable };
  }

  // New or changed Connect columns may only link to a board the person can see.
  // columns: the column objects submitted; before: the board's stored columns ([] for a new board).
  // host (Mirror v1 path only): { boardId } of the stored board, or { workspaceId } for a board being created: who may configure.
  // final (the R7 retarget check and the Mirror v1 path): the PROPOSED FINAL column list, passed explicitly by the route (PATCH /boards/:id: the submitted
  //   list, a full replacement, or the stored list when columns is absent; POST /boards/:id/columns: stored + the new column; board
  //   create: the submitted list). Missing → the stored list with the submitted columns replacing / added by key.
  async checkColumns(ctx, columns = [], before = [], { allowNew = true, host = null, final = null } = {}) {
    // Switched off (JARC_FEATURE_CONNECT_BOARDS=false), or the link index isn't ready: no new Connect/Mirror column, and existing
    // ones keep their settings.
    const prev = new Map(before.map((c) => [c.key, c]));
    const changed = (c) => { const p = prev.get(c.key); return !p ? true : JSON.stringify([p.type, p.link ?? null, p.mirror ?? null, Boolean(p.multiple)]) !== JSON.stringify([c.type, c.link ?? null, c.mirror ?? null, Boolean(c.multiple)]); };
    const touches = columns.some((c) => (c?.type === "connect" || c?.type === "mirror" || ["connect", "mirror"].includes(prev.get(c?.key)?.type)) && changed(c));
    if (!allowNew && touches) throw new ApiError(400, "VALIDATION_ERROR", "Connect and Mirror columns are switched off: they can't be added or changed.");
    // D-35-1 (switch on): no new or changed Mirror column in R7 (before any other check: no read).
    // D-35-2: and while JARC_MIRROR_COLUMNS doesn't allow configuration (read, the default, or off), whatever the code constant.
    if (!this.configurable) { const m = columns.find((c) => (c?.type === "mirror" || prev.get(c?.key)?.type === "mirror") && changed(c)); if (m) throw mirrorRefused(m); }
    // ... nor a Connect change that makes an unchanged stored Mirror follow another board (switch on only: with the switch off the
    // answers stay exactly as before). Same refusal, before any read: the answer never depends on the target.
    if (!this.configurable && allowNew) {
      const r = redirectedMirror(Array.isArray(final) ? final : [...new Map([...before, ...columns].filter((c) => c && typeof c === "object").map((c) => [c.key, c])).values()], before);
      if (r) throw mirrorRefused(r);
    }
    if (this.frozen && touches) throw unavailableError();
    // Doc 35 F2 / F3 (Mirror v1 code; off unless mirrorChecks, which only createApp's testOnly option passes): host authorization,
    // then source checks, for new or materially changed Mirrors of the final configuration.
    // D-35-2 workspaces: (configuration allowed): every new / changed / redirected Mirror needs its CURRENT host board AND its linked
    // board in listed workspaces (stored data, through the request context), after authorization (no oracle about the target).
    const scoped = this.configurable && this.scope.mode === "workspaces";
    if (this.mirrorChecks || scoped) await this.checkMirrorConfig(ctx, host, Array.isArray(final) ? final.filter(isObj) : [...new Map([...before, ...columns].filter(isObj).map((c) => [c.key, c])).values()], before, { checks: this.mirrorChecks, scoped });
    const was = new Map(before.filter((c) => c.type === "connect").map((c) => [c.key, c.link?.boardId]));
    const fresh = columns.filter((c) => c?.type === "connect" && c.link?.boardId && was.get(c.key) !== c.link.boardId);
    if (!fresh.length) return;
    const { viewable } = await this.targets(ctx, fresh.map((c) => String(c.link.boardId)), null);
    for (const c of fresh) if (!HEX.test(String(c.link.boardId)) || !viewable(String(c.link.boardId))) throw new ApiError(403, "FORBIDDEN", `"${label(c)}" can only link to a board you can open.`);
    // C3.0-b (after authorization): a new Connect column can't link to an archived board / a board in an archived workspace.
    const archived = await this.archivedOf(fresh.map((c) => viewable(String(c.link.boardId))));
    for (const c of fresh) {
      const why = archived.get(String(c.link.boardId));
      if (why) throw new ApiError(400, "VALIDATION_ERROR", `"${label(c)}" can't link to ${why === "workspace" ? "a board in an archived workspace" : "an archived board"}.`, { reason: "connect-archived", column: c.key });
    }
  }

  // Mirror v1 (doc 35 F2 / F3), on the proposed FINAL configuration, before anything is written (a refusal leaves the board, its
  // version and its columns unchanged):
  //   1. which Mirrors need checking (mirrorChanges); none → nothing is read and nothing is refused (deleting a Mirror, unrelated
  //      column changes and unchanged stored Mirrors, legacy shapes included, are never re-validated);
  //   2. F3: CAP.MIRROR_CONFIGURE on the HOST board for the actor (403, a generic message: nothing about any linked board). Reading
  //      the linked records never grants it. Under today's fixed ladder (MEMBER → EDITOR) it equals the routes' MEMBER check, so it
  //      adds no new restriction today (defense in depth; it also refuses read-only synchronized hosts);
  //   3. checkMirrorSources (target RECORD_VIEW through the Connect column, then source checks), under STRICT when strictSources is
  //      on, else the policy in force (SOURCE_POLICY, CURRENT until D-35-3 is decided).
  // D-35-2 (scoped): between 2 and 3, checkMirrorScope (workspaces: mode).
  async checkMirrorConfig(ctx, host, final, before, { checks = true, scoped = false } = {}) {
    const mirrors = mirrorChanges(final, before);
    if (!mirrors.length) return;
    if (checks && !await this.canConfigureMirrors(ctx, host)) throw new ApiError(403, "FORBIDDEN", "You can't add or change Mirror columns on this board.");
    if (scoped) await this.checkMirrorScope(ctx, host, mirrors, final);
    if (checks) await this.checkMirrorSources(ctx, mirrors, final, { policy: this.strictSources ? STRICT : SOURCE_POLICY });
  }

  // D-35-2 workspaces: configuration scope. Refused with the R7 refusal (400 mirror-not-available, the same message in every case)
  // unless the host board's CURRENT workspace (host { boardId }: re-read through the context; { workspaceId }: the stored workspace
  // a board is being created in) and every linked board's CURRENT workspace are listed. Order: host scope (no read of any linked
  // board), then the linked boards' authorization (403, the fixed message: someone who can't open a linked board learns nothing about
  // its workspace), then their scope.
  async checkMirrorScope(ctx, host, mirrors, final) {
    await ctx.visibility();
    let hostWs = host?.workspaceId ?? null;
    if (!hostWs && host?.boardId) { const id = String(host.boardId); hostWs = HEX.test(id) ? (await ctx.boards([id], { workspaceId: 1 })).get(id)?.workspaceId ?? null : null; }
    if (!this.inScope(hostWs)) throw mirrorRefused(mirrors[0]);
    const byKey = new Map(final.filter(isObj).map((c) => [c.key, c]));
    const viaOf = (m) => { const c = byKey.get(m.mirror?.via); return c?.type === "connect" ? c : null; };
    for (const m of mirrors) if (!viaOf(m) || !HEX.test(String(targetOf(viaOf(m)) ?? ""))) throw mirrorRefused(m);
    const { viewable } = await this.targets(ctx, mirrors.map((m) => targetOf(viaOf(m))), { workspaceId: 1 });
    for (const m of mirrors) { const t = viewable(targetOf(viaOf(m))); if (!t || !ctx.can(CAP.RECORD_VIEW, t)) throw new ApiError(403, "FORBIDDEN", MIRROR_TARGET_FORBIDDEN); }
    for (const m of mirrors) if (!this.inScope(viewable(targetOf(viaOf(m))).workspaceId)) throw mirrorRefused(m);
  }

  // CAP.MIRROR_CONFIGURE on the host, through the request context. host { boardId }: the stored board (reloaded by the context, so
  // the decision uses its facts); { workspaceId }: a board being created there (the board role its workspace role implies, as
  // ctx.can decides for a live board of that workspace). No host → refused (fails closed).
  async canConfigureMirrors(ctx, host) {
    if (host?.boardId) return Boolean(await ctx.canBoard(CAP.MIRROR_CONFIGURE, host.boardId));
    if (host?.workspaceId) {
      await ctx.visibility();
      return capabilitiesFor({ boardRole: impliedBoardRole(ctx.workspaceRole(host.workspaceId)), realRole: ctx.realRole(host.workspaceId), readOnly: false, mode: ctx.mode }).has(CAP.MIRROR_CONFIGURE);
    }
    return false;
  }

  // Doc 35 F2: configuration-time checks for new or changed Mirror columns. mirrors: those Mirrors; columns: the board's columns
  // before the change followed by the submitted ones (a later entry with the same key wins). The order means a refusal never tells
  // an author anything about a board they can't open:
  //   1. the Mirror follows a Connect column of this board (400 connect-missing; the schema's checkMirrors normally refuses first);
  //   2. the author can view that column's linked board and its records (403 with ONE fixed message: no column label, board name or
  //      ID, and nothing about the linked board's columns. The Connect column's label comes from the final list, which on POST
  //      /columns includes stored host columns; once column visibility (P4-5) can hide a host column, echoing its label would
  //      disclose it, so the message names no column at all);
  //   3. the source column exists there and is visible to the author (400 source-missing; a hidden column reads as missing);
  //   4. its type fits `show` under the shared source policy (400 source-type; domain/mirror-sources.js, D-35-3).
  // Reads: one boards $in (columns projected) for every linked board, through the request context.
  async checkMirrorSources(ctx, mirrors, columns, { policy = SOURCE_POLICY } = {}) {
    if (!mirrors.length) return;
    const byKey = new Map(columns.filter(Boolean).map((c) => [c.key, c]));
    const viaOf = (m) => { const c = byKey.get(m.mirror?.via); return c?.type === "connect" ? c : null; };
    const refuse = (m, reason, text) => new ApiError(400, "VALIDATION_ERROR", `"${label(m)}": ${text}`, { reason, column: String(m.key ?? "").slice(0, 64) });
    for (const m of mirrors) if (!viaOf(m)) throw refuse(m, "connect-missing", "a Mirror column must follow a Connect column of this board.");
    const { viewable } = await this.targets(ctx, mirrors.map((m) => targetOf(viaOf(m))), { columns: 1 });
    for (const m of mirrors) {
      const via = viaOf(m), target = viewable(targetOf(via));
      if (!target || !ctx.can(CAP.RECORD_VIEW, target) || !columnVisible(target, via)) throw new ApiError(403, "FORBIDDEN", MIRROR_TARGET_FORBIDDEN);
      const src = (target.columns || []).find((x) => x.key === m.mirror?.column);
      if (!src || !columnVisible(target, src)) throw refuse(m, "source-missing", "the column to show doesn't exist on the linked board.");
      if (!sourceFits(m.mirror?.show, src.type, policy)) throw refuse(m, "source-type", `a ${src.type} column can't be shown as "${m.mirror?.show ?? "list"}".`);
    }
  }

  // Before records are written. writes: [{ values, current }] — the values object being written and, on update paths, the
  // record's STORED values (null on create). Rules (plan 17 §1.2 row 10, §2):
  //   - A Connect key that is PRESENT in a write (update paths: whatever the value, so [] / "" / null can't clear links on a
  //     board the writer can't open; create paths: only a non-empty value) needs board.view on the linked board. Authorization
  //     comes first, before any value is validated (no oracle for an unauthorized caller).
  //   - Tolerant writes: IDs already stored that no longer exist on the linked board (deleted, moved) are DROPPED from the value
  //     and reported in the result; only NEWLY ADDED IDs must exist, on that board, and not be archived.
  //   - Two-way (X3, C3.2, not built): host record.editValues + target board.view for added AND removed IDs + reciprocal
  //     record.editValues on the target, or the whole write is refused.
  // allowWrite false (switched off): links stay as they are; any Connect value in the request is refused.
  // → { dropped: { [connectKey]: count } }
  // authorizeOnly (C3.1-1): the single relationship writer (relations/record-links.js stageCells) does the existence / archived /
  // tolerant-drop checks INSIDE the write transaction; this then only authorizes (and applies the switch, readiness and the ID
  // bound), with no database read of the linked records.
  async checkLinks(ctx, board, writes, { allowWrite = true, mode = "update", authorizeOnly = false } = {}) {
    const connects = connectsOf(board);
    const result = { dropped: {} };
    const touched = connects.filter((c) => writes.some((w) => has(w.values, c.key)));
    if (!touched.length) return result;
    if (!allowWrite) throw new ApiError(400, "VALIDATION_ERROR", "Connect columns are switched off: links can't be changed.");
    if (this.frozen) throw unavailableError();
    const needs = touched.filter((c) => mode === "update" || writes.some((w) => has(w.values, c.key) && present(w.values[c.key])));
    if (!needs.length) return result;
    const { viewable, loaded } = await this.targets(ctx, needs.map(targetOf), null);
    // C3.0-a + owner decision 2026-12-01: a column whose linked board was deleted, for a writer authorized for that board's former
    // context (relation-guard.disclosedDeleted), takes no new links (400, reason connect-broken); clearing it is allowed (there is no
    // board left whose links need protecting). Every other writer gets the 403 of an inaccessible board, with the same message —
    // deleted and inaccessible can't be told apart. Every other column: 403 first.
    const disclosed = this.brokenState ? await this.disclosed(ctx, needs.map(targetOf), loaded, viewable) : new Set();
    const isBroken = (c) => { const t = targetOf(c); return Boolean(t) && !loaded.get(t) && disclosed.has(t); };
    for (const c of needs) {
      if (isBroken(c)) {
        if (writes.some((w) => has(w.values, c.key) && present(w.values[c.key]))) throw new ApiError(400, "VALIDATION_ERROR", `"${label(c)}" can't take links: the board it links to was deleted.`, { reason: "connect-broken", column: c.key });
        continue;
      }
      if (!viewable(targetOf(c))) throw new ApiError(403, "FORBIDDEN", `You can't change links in "${label(c)}": you can't open the board it links to.`);
    }
    // Authorized. Malformed values are left to checkValue (400 with its own message).
    const wellFormed = (v) => Array.isArray(v) && v.every((id) => typeof id === "string" && HEX.test(id));
    const byTarget = new Map(); // target hex → Set(ids to look up)
    for (const c of needs) for (const w of writes) {
      const v = w.values?.[c.key];
      if (!wellFormed(v)) continue;
      const set = byTarget.get(targetOf(c)) || new Set();
      v.forEach((id) => set.add(id));
      byTarget.set(targetOf(c), set);
    }
    if ([...byTarget.values()].reduce((n, s) => n + s.size, 0) > LIMITS.writeIds) throw new ApiError(400, "VALIDATION_ERROR", `At most ${LIMITS.writeIds} linked records can be written at once.`);
    if (authorizeOnly) return result; // C3.0-b then runs in the writer's transaction (stageCells), on the NEWLY added IDs
    // C3.0-b (switch on, no single writer): linked boards that take no new links (archived / archived workspace).
    const archivedTargets = await this.archivedOf([...byTarget.keys()].map((t) => viewable(t)));
    const found = new Map(); // target hex → Map(id → { archived })
    await Promise.all([...byTarget].map(async ([t, ids]) => {
      const docs = await this.repos.records.findByIds(new ObjectId(t), [...ids].map((id) => new ObjectId(id)), { projection: { _id: 1, archived: 1 }, maxTimeMS: LIMITS.timeMS });
      found.set(t, new Map(docs.map((d) => [d._id.toHexString(), { archived: Boolean(d.archived) }])));
    }));
    for (const c of needs) {
      const there = found.get(targetOf(c)) || new Map();
      for (const w of writes) {
        const v = w.values?.[c.key];
        if (!wellFormed(v)) continue;
        const stored = new Set(Array.isArray(w.current?.[c.key]) ? w.current[c.key] : []);
        const added = v.filter((id) => !stored.has(id));
        const missing = added.filter((id) => !there.has(id));
        if (added.length && archivedTargets.has(targetOf(c))) throw archivedLinkError(c, archivedTargets.get(targetOf(c)));
        if (missing.length) throw new ApiError(400, "VALIDATION_ERROR", `"${label(c)}" links ${missing.length === 1 ? "a record that isn't" : `${missing.length} records that aren't`} on the linked board.`);
        if (added.some((id) => there.get(id).archived)) throw new ApiError(400, "VALIDATION_ERROR", `"${label(c)}" can't link an archived record.`);
        const kept = v.filter((id) => there.has(id));
        if (kept.length !== v.length) { result.dropped[c.key] = (result.dropped[c.key] || 0) + (v.length - kept.length); w.values[c.key] = kept; }
      }
    }
    return result;
  }

  // For some records of a board (those on screen): the names of their linked records and their mirror values, for this reader.
  //   { linked: { [connectKey]: { [linkedId]: { name, archived } } }, values: { [recordId]: { [mirrorKey]: value } },
  //     restricted: [Connect keys whose linked board this reader can't see, and the Mirrors that follow them],
  //     unavailable: [mirror keys that can't be shown], unavailableReasons: { [key]: reason }, partial: { [key]: reason } }
  // Reasons: connect-missing (orphan Mirror: its Connect column is gone), source-missing, source-type, relations-unavailable,
  // broken (C3.0-a: a Connect column whose linked board was deleted, reported only to a reader authorized for that board's former
  // context — owner decision 2026-12-01; anyone else gets `restricted`, as for an inaccessible board; also listed in `broken: [keys]`,
  // only when there are some) and connect-broken (a Mirror following such a column, doc 24). A broken column is not `restricted`.
  // Partial: rows, cell-limit, linked-limit, target-boards, mirror-limit, time-budget.
  // Reads: host records (Connect keys only), memberships (memo; 0 for SYSTEM_ADMIN), ONE boards $in (projected), then ONE
  // records findByIds per distinct visible linked board (≤ LIMITS.parallel at a time): 3 + B.
  async resolve(ctx, board, recordIds) {
    const started = Date.now();
    const out = { linked: {}, values: {}, restricted: [], unavailable: [], unavailableReasons: {}, partial: {} };
    const unavailable = (key, reason) => { if (!out.unavailable.includes(key)) out.unavailable.push(key); out.unavailableReasons[key] = reason; };
    const connects = connectsOf(board), connectKeys = new Set(connects.map((c) => c.key));
    const mirrors = board.columns.filter((c) => c.type === "mirror");
    for (const m of mirrors) if (!connectKeys.has(m.mirror?.via)) unavailable(m.key, "connect-missing"); // flagged, never deleted
    if (this.frozen) { for (const c of [...connects, ...mirrors]) unavailable(c.key, "relations-unavailable"); out.status = "unavailable"; return out; }
    if (!connects.length || !recordIds.length) return out;
    const unique = [...new Set(recordIds)];
    if (unique.length > LIMITS.records) out.partial._rows = "rows";
    const ids = unique.slice(0, LIMITS.records).map((id) => new ObjectId(id));
    const records = await this.repos.records.findByIds(board._id, ids, { projection: Object.fromEntries(connects.map((c) => [`values.${c.key}`, 1])), maxTimeMS: LIMITS.timeMS });
    for (const r of records) out.values[r._id.toHexString()] = {};
    // One boards $in for every linked board, with what the mirrors need (columns, groups) merged into the authorization fields.
    const { viewable, loaded } = await this.targets(ctx, connects.map(targetOf), { columns: 1, groups: 1, ...(this.archivedState ? { archived: 1 } : {}) });
    const disclosed = this.brokenState ? await this.disclosed(ctx, connects.map(targetOf), loaded, viewable) : new Set();
    const live = mirrors.filter((m) => connectKeys.has(m.mirror?.via));
    const computed = new Set(live.slice(0, LIMITS.mirrors).map((m) => m.key));
    for (const m of live.slice(LIMITS.mirrors)) out.partial[m.key] = "mirror-limit";
    // Per Connect column: restricted, or its target and its mirrors' sources.
    const plan = new Map(); // target hex → { board, columns: [{ c, sources: Map(mirrorKey → source column) }] }
    for (const c of connects) {
      const via = live.filter((m) => m.mirror.via === c.key);
      const t = targetOf(c), target = viewable(t);
      // C3.0-a broken: the linked board no longer exists (a well-formed ID the context finds no board for) AND this reader is
      // authorized for its former context (owner decision 2026-12-01). Not a lock: no IDs, no names; its Mirrors are unavailable
      // (connect-broken). Any other reader falls through to `restricted` below, exactly like an inaccessible board.
      if (t && !loaded.get(t) && disclosed.has(t)) {
        (out.broken ||= []).push(c.key);
        unavailable(c.key, "broken");
        for (const m of via) unavailable(m.key, "connect-broken");
        continue;
      }
      // Host record.view equals board.view until P4-5; the linked records' record.view equals the target's board.view.
      if (!target || !ctx.can(CAP.RECORD_VIEW, target) || !columnVisible(target, c)) { out.restricted.push(c.key, ...via.map((m) => m.key)); continue; }
      const sources = new Map();
      // D-35-2 (after restricted, so a reader without access learns nothing about scope): off → no Mirror value at all; workspaces:
      // → only when the host board AND this linked board are CURRENTLY in listed workspaces (stored data, re-read on every request).
      // The Connect column itself is unaffected. read / on (and unset): nothing changes.
      const scopeReason = this.scope.mode === "off" ? "mirror-off" : this.scope.mode === "workspaces" && !(this.inScope(board.workspaceId) && this.inScope(target.workspaceId)) ? "mirror-out-of-scope" : null;
      for (const m of via) {
        const src = (target.columns || []).find((x) => x.key === m.mirror.column);
        // Precedence restricted → broken → Mirror states → unavailable: a source column this reader can't see is "restricted"
        // before any scope state or source-type reason (which would otherwise describe a column hidden from them).
        if (src && !columnVisible(target, src) && (scopeReason || computed.has(m.key))) { out.restricted.push(m.key); if (scopeReason) delete out.partial[m.key]; continue; }
        if (scopeReason) { unavailable(m.key, scopeReason); delete out.partial[m.key]; continue; }
        if (!computed.has(m.key)) continue;
        const show = m.mirror.show;
        if (!src) unavailable(m.key, "source-missing");
        else if (!sourceFits(show, src.type)) unavailable(m.key, "source-type");
        else sources.set(m.key, src);
      }
      const entry = plan.get(t) || { board: target, columns: [] };
      entry.columns.push({ c, sources });
      plan.set(t, entry);
    }
    // C3.0-b marker (switch on only; +1 workspaces read when a visible linked board isn't archived itself): Connect columns whose
    // linked board is archived or in an archived workspace. Their links read as usual; the picker takes no new ones.
    const archived = await this.archivedOf([...plan.values()].map((e) => e.board));
    for (const [t, entry] of plan) if (archived.has(t)) for (const { c } of entry.columns) (out.archived ||= []).push(c.key);
    // I-2 (review 32b): with the Connect switch OFF, the rest is the production code of ffd2887, verbatim (resolveLegacy): same
    // keys, same column-level partial values, same per-ID link budget, same order. The per-record completeness, counts, budget and
    // display caps below apply only while Connect is on.
    if (!this.brokenState) return this.resolveLegacy(out, plan, records, board, started);
    // Linked IDs per visible target board, deduplicated across its Connect columns, bounded per cell and in all.
    // Owner requirement (Mirror aggregates, 2026-12-01): every RECORD is resolved completely or not at all. A bound hit for a record
    // marks THAT record's Connect column and every Mirror through it in `incomplete: { [recordId]: { [key]: reason } }`, and its
    // Mirror value is left out — a partial sum / avg / min / max / count / list is never presented as complete. The column-level
    // `partial[key]` mark is kept too (as before). Only VISIBLE linked boards take part (restricted columns are never in `plan`), so
    // neither mark depends on data the reader can't see.
    const mirrorsOf = new Map();
    for (const [, entry] of plan) for (const { c, sources } of entry.columns) mirrorsOf.set(c.key, [...sources.keys()]);
    const flag = (c, reason) => { out.partial[c.key] = reason; for (const k of mirrorsOf.get(c.key) || []) out.partial[k] = reason; };
    const incomplete = new Map(); // record hex → Map(key → reason)
    const markRecord = (rid, c, reason) => {
      flag(c, reason);
      const m = incomplete.get(rid) || new Map();
      for (const k of [c.key, ...(mirrorsOf.get(c.key) || [])]) if (!m.has(k)) m.set(k, reason);
      incomplete.set(rid, m);
    };
    const isIncomplete = (rid, key) => Boolean(incomplete.get(rid)?.has(key));
    const rawIds = (r, c) => (Array.isArray(r.values?.[c.key]) ? r.values[c.key].filter((id) => typeof id === "string" && HEX.test(id)) : []);
    const cellIds = (r, c) => rawIds(r, c).slice(0, LIMITS.perCell);
    // Records in REQUEST order (findByIds answers in any order), so the bounds favour the rows asked for first.
    const position = new Map(ids.map((id, i) => [id.toHexString(), i]));
    const ordered = [...records].sort((x, y) => position.get(x._id.toHexString()) - position.get(y._id.toHexString()));
    let budget = LIMITS.linked;
    const targets = [...plan].slice(0, LIMITS.targetBoards);
    for (const [, entry] of [...plan].slice(LIMITS.targetBoards)) for (const { c } of entry.columns) { flag(c, "target-boards"); for (const r of ordered) if (rawIds(r, c).length) markRecord(r._id.toHexString(), c, "target-boards"); }
    const wantedOf = new Map(targets.map(([t]) => [t, new Set()]));
    // Per record, atomically: all of its new linked IDs (every visible target) fit in what is left of LIMITS.linked, or none is
    // asked for and the record is incomplete ("linked-limit") — the 10,000-ID split never cuts through a record's links. A cell over
    // LIMITS.perCell is incomplete for that record ("cell-limit"; its first perCell names are still listed).
    for (const r of ordered) {
      const rid = r._id.toHexString(), need = new Map(); let n = 0;
      for (const [t, entry] of targets) for (const { c } of entry.columns) {
        if (rawIds(r, c).length > LIMITS.perCell) markRecord(rid, c, "cell-limit");
        for (const id of cellIds(r, c)) {
          if (wantedOf.get(t).has(id)) continue;
          const set = need.get(t) || new Set();
          if (!set.has(id)) { set.add(id); n += 1; }
          need.set(t, set);
        }
      }
      if (n > budget) { for (const [, entry] of targets) for (const { c } of entry.columns) if (rawIds(r, c).length) markRecord(rid, c, "linked-limit"); continue; }
      for (const [t, set] of need) for (const id of set) wantedOf.get(t).add(id);
      budget -= n;
    }
    const work = targets.map(([t, entry]) => {
      const fields = { archived: 1, groupId: 1, "values.serial": 1 };
      for (const { sources } of entry.columns) for (const s of sources.values()) if (s.type !== "group") fields[`values.${s.key}`] = 1;
      return { t, entry, wanted: wantedOf.get(t), fields };
    });
    const docsByTarget = new Map();
    for (let i = 0; i < work.length; i += LIMITS.parallel) {
      const slice = work.slice(i, i + LIMITS.parallel);
      if (Date.now() - started > LIMITS.budgetMS) { for (const w of slice) for (const { c } of w.entry.columns) { flag(c, "time-budget"); for (const r of ordered) if (rawIds(r, c).length) markRecord(r._id.toHexString(), c, "time-budget"); } continue; }
      await Promise.all(slice.map(async (w) => {
        const docs = w.wanted.size ? await this.repos.records.findByIds(w.entry.board._id, [...w.wanted].map((id) => new ObjectId(id)), { projection: w.fields, maxTimeMS: LIMITS.timeMS }) : [];
        docsByTarget.set(w.t, new Map(docs.map((d) => [d._id.toHexString(), d])));
      }));
    }
    for (const w of work) {
      const byId = docsByTarget.get(w.t);
      if (!byId) continue; // skipped by the time budget (already marked)
      const target = w.entry.board;
      const groupName = (d) => (target.groups || []).find((g) => g.id === d.groupId)?.name ?? "";
      for (const { c, sources } of w.entry.columns) {
        const linked = {};
        for (const r of ordered) for (const id of cellIds(r, c)) { const d = byId.get(id); if (d) { const n = this.brokenState ? shorten(String(d.values?.serial ?? ""), LIMITS.nameChars) : { text: String(d.values?.serial ?? ""), cut: false }; linked[id] = { name: n.text, archived: Boolean(d.archived), ...(n.cut ? { truncated: true } : {}) }; } }
        out.linked[c.key] = linked;
        for (const r of ordered) {
          const rid = r._id.toHexString();
          // Linked records = the cell's IDs that resolve to a live (not archived) record of this visible board; the Mirror inputs.
          const docs = cellIds(r, c).map((id) => byId.get(id)).filter((d) => d && !d.archived);
          for (const [key, src] of sources) {
            if (isIncomplete(rid, key)) continue; // never a partial aggregate
            const show = board.columns.find((m) => m.key === key).mirror.show;
            const value = RelatedService.summarise(docs.map((d) => (src.type === "group" ? groupName(d) : d.values?.[src.key])), src, show);
            out.values[rid][key] = Array.isArray(value) && this.brokenState ? RelatedService.capList(value, (t) => (((out.listTruncated ||= {})[rid] ||= {})[key] = t)) : value;
            // Two distinct counts, by name: linkedRecords (resolving, authorized links) and nonEmptyValues (of the source column).
            if (show === "count") ((out.counts ||= {})[rid] ||= {})[key] = { linkedRecords: docs.length, nonEmptyValues: value };
          }
        }
      }
    }
    if (incomplete.size) out.incomplete = Object.fromEntries([...incomplete].map(([rid, m]) => [rid, Object.fromEntries(m)]));
    return this.fitBudget(out, ids.map((id) => id.toHexString()), records);
  }

  // Switch OFF (I-2): the bound handling and Mirror computation of production ffd2887, unchanged line for line (do not edit; the
  // parity test compares the whole /related answer with ffd2887's own code).
  async resolveLegacy(out, plan, records, board, started) {
    // Linked IDs per visible target board, deduplicated across its Connect columns, bounded per cell and in all.
    // A bound hit on a Connect column is also reported on every Mirror computed through it (its count / sum / list is incomplete).
    const mirrorsOf = new Map();
    for (const [, entry] of plan) for (const { c, sources } of entry.columns) mirrorsOf.set(c.key, [...sources.keys()]);
    const flag = (c, reason) => { out.partial[c.key] = reason; for (const k of mirrorsOf.get(c.key) || []) out.partial[k] = reason; };
    let budget = LIMITS.linked;
    const targets = [...plan].slice(0, LIMITS.targetBoards);
    for (const [, entry] of [...plan].slice(LIMITS.targetBoards)) for (const { c } of entry.columns) flag(c, "target-boards");
    const cellIds = (r, c) => {
      const v = Array.isArray(r.values?.[c.key]) ? r.values[c.key].filter((id) => typeof id === "string" && HEX.test(id)) : [];
      if (v.length > LIMITS.perCell) { flag(c, "cell-limit"); return v.slice(0, LIMITS.perCell); }
      return v;
    };
    const work = targets.map(([t, entry]) => {
      const wanted = new Set();
      for (const { c } of entry.columns) for (const r of records) for (const id of cellIds(r, c)) {
        if (wanted.has(id)) continue;
        if (budget <= 0) { flag(c, "linked-limit"); continue; }
        wanted.add(id); budget -= 1;
      }
      const fields = { archived: 1, groupId: 1, "values.serial": 1 };
      for (const { sources } of entry.columns) for (const s of sources.values()) if (s.type !== "group") fields[`values.${s.key}`] = 1;
      return { t, entry, wanted, fields };
    });
    const docsByTarget = new Map();
    for (let i = 0; i < work.length; i += LIMITS.parallel) {
      const slice = work.slice(i, i + LIMITS.parallel);
      if (Date.now() - started > LIMITS.budgetMS) { for (const w of slice) for (const { c } of w.entry.columns) flag(c, "time-budget"); continue; }
      await Promise.all(slice.map(async (w) => {
        const docs = w.wanted.size ? await this.repos.records.findByIds(w.entry.board._id, [...w.wanted].map((id) => new ObjectId(id)), { projection: w.fields, maxTimeMS: LIMITS.timeMS }) : [];
        docsByTarget.set(w.t, new Map(docs.map((d) => [d._id.toHexString(), d])));
      }));
    }
    for (const w of work) {
      const byId = docsByTarget.get(w.t);
      if (!byId) continue; // skipped by the time budget (already reported as partial)
      const target = w.entry.board;
      const groupName = (d) => (target.groups || []).find((g) => g.id === d.groupId)?.name ?? "";
      for (const { c, sources } of w.entry.columns) {
        const linked = {};
        for (const r of records) for (const id of cellIds(r, c)) { const d = byId.get(id); if (d) linked[id] = { name: String(d.values?.serial ?? ""), archived: Boolean(d.archived) }; }
        out.linked[c.key] = linked;
        for (const r of records) {
          const docs = cellIds(r, c).map((id) => byId.get(id)).filter((d) => d && !d.archived);
          for (const [key, src] of sources) out.values[r._id.toHexString()][key] = RelatedService.summarise(docs.map((d) => (src.type === "group" ? groupName(d) : d.values?.[src.key])), src, board.columns.find((m) => m.key === key).mirror.show);
        }
      }
    }
    return out;
  }

  // F4 + F6 (doc 35 §8, D-35-7): at most byteBudget bytes of JSON, while Connect is on (switch off: exactly as before, no budget).
  // Over it, rows are taken in request order, each whole (its mirrored values and the names of ITS linked records):
  //   - a row that fits is kept;
  //   - a row that doesn't fit in what is LEFT is skipped (cut: left out, `partial._rows` = "payload-limit"; the browser shows it
  //     as partial and asks again), and the following rows still go in while they fit;
  //   - a row that couldn't fit even ALONE is listed in `rowsUnavailable` (no data for it; the browser shows it as partial and
  //     doesn't ask again), so one oversized row never cuts the rows after it on every retry.
  // Continuation: cut rows are listed in `omitted` (IDs the caller asked for); the browser asks for them again at once, first in the
  // next request, so each follow-up either returns its first row or lists it in rowsUnavailable — it always progresses.
  // Residual (documented, doc 25 §20.7 G-14): a rowsUnavailable row is never shown until its links change; names shared by several
  // rows are counted once (a row's cost depends on earlier rows); the estimate is checked by a final measure.
  // Only what this reader may see is measured (restricted columns contribute nothing to `values` or `linked`), so neither mark
  // reveals anything about restricted links. → the (possibly trimmed) response
  fitBudget(out, order, records) {
    const bytes = (x) => Buffer.byteLength(JSON.stringify(x), "utf8");
    if (!this.brokenState || bytes(out) <= this.byteBudget) return out;
    const budget = this.byteBudget;
    const byId = new Map(records.map((r) => [r._id.toHexString(), r]));
    const keys = Object.keys(out.linked);
    const fit = { ...out, linked: Object.fromEntries(keys.map((k) => [k, {}])), values: {}, partial: { ...out.partial, _rows: "payload-limit" }, rowsUnavailable: [], omitted: [], incomplete: {}, counts: {}, listTruncated: {} };
    // A row's own parts (they travel with the row): mirrored values, its incomplete marks, its two counts.
    const partsOf = (id) => [["values", out.values[id]], ["incomplete", out.incomplete?.[id]], ["counts", out.counts?.[id]], ["listTruncated", out.listTruncated?.[id]]].filter(([, v]) => v !== undefined);
    const base = bytes(fit);
    // I-1 (review 32b): every row asked for RESERVES its slot in a list up front ("<id>", in omitted or rowsUnavailable), so the
    // decisions below can never be undone by those lists: a row that fits alone with every other row omitted is always kept when it
    // comes first, and a kept row is never taken back. Rows that can't fit alone even then go to rowsUnavailable.
    const slot = (id) => id.length + 3;
    const reserved = order.reduce((n, id) => n + (out.values[id] && byId.get(id) ? slot(id) : 0), 0);
    let size = base + reserved, cut = false;
    const namesOf = (r) => { const list = []; for (const k of keys) for (const l of (Array.isArray(r.values?.[k]) ? r.values[k] : []).slice(0, LIMITS.perCell)) if (out.linked[k][l] && !list.some((n) => n[0] === k && n[1] === l)) list.push([k, l]); return list; };
    const nameCost = ([k, l]) => bytes(out.linked[k][l]) + l.length + 4;
    for (const id of order) {
      const v = out.values[id], r = byId.get(id);
      if (!v || !r) continue;
      const parts = partsOf(id), names = namesOf(r), rowCost = parts.reduce((n, [, x]) => n + bytes(x) + id.length + 4, 0);
      const alone = rowCost + names.reduce((n, x) => n + nameCost(x), 0);
      if (base + reserved + alone > budget) { fit.rowsUnavailable.push(id); continue; }
      const fresh = names.filter(([k, l]) => !fit.linked[k][l]);
      const cost = rowCost + fresh.reduce((n, x) => n + nameCost(x), 0);
      if (size + cost > budget) { cut = true; fit.omitted.push(id); continue; }
      for (const [part, x] of parts) fit[part][id] = x;
      for (const [k, l] of fresh) fit.linked[k][l] = out.linked[k][l];
      size += cost;
    }
    if (!cut) { delete fit.partial._rows; if (Object.prototype.hasOwnProperty.call(out.partial, "_rows")) fit.partial._rows = out.partial._rows; }
    for (const part of ["rowsUnavailable", "omitted"]) if (!fit[part].length) delete fit[part];
    for (const part of ["incomplete", "counts", "listTruncated"]) if (!Object.keys(fit[part]).length) delete fit[part];
    // m-1: strict. The accounting above is an upper bound (each part's key is counted, every list slot reserved), so this holds;
    // the guard only matters if the lists alone outgrow a tiny budget: omitted IDs are then dropped (the rows stay cut: _rows).
    // Only reachable when the lists alone outgrow the budget (≥ 200 + 27 B per row: never at 1 MB): IDs are dropped from the lists
    // (omitted first), and those rows stay cut (_rows) without a follow-up.
    while (bytes(fit) > budget) {
      const list = fit.omitted?.length ? "omitted" : fit.rowsUnavailable?.length ? "rowsUnavailable" : null;
      if (!list) break;
      fit[list].pop(); if (!fit[list].length) delete fit[list];
      fit.partial._rows = "payload-limit";
    }
    return fit;
  }

  // The mirrored value: the linked records' values as a list, or one number / date worked out from them.
  // Display cap of a Mirror list (presentation only; see LIMITS.listCellBytes). onCut({ shown, total, shortened }) when anything was
  // left out or shortened. → the items to show
  static capList(items, onCut) {
    const shown = [];
    let bytes = 2, shortened = false;
    for (const item of items) {
      const s = shorten(String(item), LIMITS.listItemChars);
      const cost = Buffer.byteLength(JSON.stringify(s.text), "utf8") + 1;
      if (bytes + cost > LIMITS.listCellBytes) break;
      shown.push(s.text); bytes += cost; shortened ||= s.cut;
    }
    if (shown.length < items.length || shortened) onCut({ shown: shown.length, total: items.length, shortened });
    return shown;
  }

  static summarise(values, source, show) {
    const filled = values.filter(present);
    if (show === "count") return filled.length;
    if (["sum", "avg", "min", "max"].includes(show)) {
      const nums = filled.flatMap((v) => (Array.isArray(v) ? v : [v])).map(asNumber).filter((n) => n !== null);
      if (!nums.length) return null;
      if (show === "sum") return nums.reduce((a, b) => a + b, 0);
      if (show === "avg") return nums.reduce((a, b) => a + b, 0) / nums.length;
      return show === "min" ? Math.min(...nums) : Math.max(...nums);
    }
    if (show === "earliest" || show === "latest") {
      const days = filled.map(String).filter((d) => /^\d{4}-\d{2}-\d{2}/.test(d)).sort();
      return days.length ? (show === "earliest" ? days[0] : days.at(-1)) : null;
    }
    // list: each linked record's value, in link order; lists (People, several labels) flattened; true/false as text.
    return filled.flatMap((v) => (Array.isArray(v) ? v : [v])).map((v) => (typeof v === "boolean" ? (v ? "Yes" : "No") : String(v)));
  }
}

module.exports = { RelatedService, LIMITS, MIRROR_CONFIG_ENABLED, mirrorChanges };
