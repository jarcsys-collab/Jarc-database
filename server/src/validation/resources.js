// Request validation for the resource API. Each function returns a new object containing only allowed, checked
// fields, so request bodies are never passed to MongoDB as they arrive.
const { fail, requireBody, allowOnly, text, color, bool, finiteNumber, version, queryString, parseId, isObject, isSafeKey } = require("./common");
const { ObjectId } = require("mongodb");
const recordFilter = require("../domain/record-filter");
const facets = require("../domain/record-facets");
const { iconValue } = require("./appearance");
const { typedValue } = require("./record-values");
const { normalizeColumn, normalizeColumns, normalizeGroups, normalizeSavedViews, groupColumnOf, checkValue, hasValue, isMultiColumn, valueList, incomingSettings, columnSettingsFor, PRIMARY_KEY, LIMITS, COLUMN_TYPES } = require("../domain/board-schema");

const POSITION = { min: -1e15, max: 1e15 };

// ---- Workspaces
const WORKSPACE_FIELDS = { name: (v) => text(v, "name", { required: true }), description: (v) => text(v, "description", { max: 5000 }), icon: (v) => iconValue(v), color: (v) => color(v), archived: (v) => bool(v, "archived"), position: (v) => finiteNumber(v, "position", POSITION) };

function pickFields(body, rules) {
  const result = {};
  for (const [key, check] of Object.entries(rules)) if (body[key] !== undefined) result[key] = check(body[key]);
  return result;
}

function workspaceCreate(raw) {
  const body = requireBody(raw);
  allowOnly(body, ["name", "description", "icon", "color", "position"], "the workspace");
  const fields = pickFields(body, WORKSPACE_FIELDS);
  if (fields.name === undefined) fail("name is required.");
  return { description: "", icon: fields.name.slice(0, 1).toUpperCase(), color: "", ...fields };
}

function workspacePatch(raw) {
  const body = requireBody(raw);
  allowOnly(body, ["expectedVersion", ...Object.keys(WORKSPACE_FIELDS)], "the workspace update");
  const expectedVersion = version(body.expectedVersion);
  const set = pickFields(body, WORKSPACE_FIELDS);
  if (!Object.keys(set).length) fail("Send at least one field to change.");
  return { expectedVersion, set };
}

// ---- Boards
const BOARD_SIMPLE_FIELDS = { name: (v) => text(v, "name", { required: true }), description: (v) => text(v, "description", { max: 5000 }), icon: (v) => iconValue(v), archived: (v) => bool(v, "archived"), position: (v) => finiteNumber(v, "position", POSITION), manualOrder: (v) => bool(v, "manualOrder"), nextItemNumber: (v) => wholeNumber(v, "nextItemNumber") };
const wholeNumber = (v, label) => { if (!Number.isSafeInteger(v) || v < 1 || v > 1e9) fail(`${label} must be a whole number of at least 1.`); return v; };

function boardCreate(raw, { actorId, now }) {
  const body = requireBody(raw);
  allowOnly(body, [...Object.keys(BOARD_SIMPLE_FIELDS), "columns", "groups", "savedViews"], "the board");
  const fields = pickFields(body, BOARD_SIMPLE_FIELDS);
  if (fields.name === undefined) fail("name is required.");
  const result = { description: "", icon: "D", archived: false, manualOrder: false, ...fields };
  if (body.columns !== undefined) {
    result.columns = normalizeColumns(body.columns);
    // Display settings (G3) sent on the columns (a duplicated board, a template) are stored apart, in columnSettings.
    const settings = columnSettingsFor(body.columns, result.columns);
    if (settings) result.columnSettings = settings;
  }
  if (body.groups !== undefined) result.groups = normalizeGroups(body.groups);
  if (body.savedViews !== undefined) result.savedViews = normalizeSavedViews(body.savedViews, { actorId, now });
  return result;
}

// Column changes through PATCH are limited to changes that never rewrite record values: add columns, rename labels,
// reorder, show/hide, width, required, default, options and connection. Removing a column or changing a column's
// type would change stored values, so those need a dedicated endpoint (later stage) and are rejected here.
function boardPatch(raw, board, { actorId, now, canEditShared = true }) {
  const body = requireBody(raw);
  allowOnly(body, ["expectedVersion", ...Object.keys(BOARD_SIMPLE_FIELDS), "columns", "groups", "savedViews"], "the board update");
  const expectedVersion = version(body.expectedVersion);
  const set = pickFields(body, BOARD_SIMPLE_FIELDS);
  let removedGroupIds = [];
  if (body.columns !== undefined) {
    const columns = normalizeColumns(body.columns);
    const next = new Map(columns.map((c) => [c.key, c]));
    for (const column of board.columns) {
      if (!next.has(column.key)) fail(`Column "${column.label || column.key}" can't be removed with a board update.`);
      if (next.get(column.key).type !== column.type) fail(`The type of column "${column.label || column.key}" can't be changed with a board update.`);
      // One value ↔ several values rewrites stored values: POST /boards/:id/columns/:key/type { type, multiple }.
      if (Boolean(next.get(column.key).multiple) !== Boolean(column.multiple)) fail(`Switching "${column.label || column.key}" between one and several values can't be done with a board update.`);
      // A Connect column's stored IDs belong to its linked board: pointing it at another board would discard them (S0-A).
      if (column.type === "connect" && column.link?.boardId && next.get(column.key).link?.boardId !== column.link.boardId) fail(`The board that "${column.label || column.key}" links to can't be changed. Add a new Connect column instead.`);
    }
    for (const column of columns) assertNotRetired(board, column);
    if (groupColumnOf(columns)?.key !== groupColumnOf(board.columns)?.key) fail("The board's group column can't be changed with a board update.");
    set.columns = columns;
    // Column display settings (G3 / D12) are written in the same versioned $set, apart from the columns (board-schema
    // columnSettingsFor): a column sent WITHOUT `settings` keeps its stored ones (an older tab or a script never erases
    // them), `settings: null` clears them, an object replaces them. null here = remove the field (board repository).
    const settings = columnSettingsFor(body.columns, columns, board);
    if (JSON.stringify(settings) !== JSON.stringify(board.columnSettings ?? null)) set.columnSettings = settings;
  }
  if (body.groups !== undefined) {
    const groups = normalizeGroups(body.groups);
    const kept = new Set(groups.map((g) => g.id));
    removedGroupIds = board.groups.filter((g) => !kept.has(g.id)).map((g) => g.id);
    set.groups = groups;
  }
  if (body.savedViews !== undefined) set.savedViews = normalizeSavedViews(body.savedViews, { existing: board.savedViews, actorId, now, canEditShared });
  if (!Object.keys(set).length) fail("Send at least one field to change.");
  return { expectedVersion, set, removedGroupIds };
}

// ---- Records
// values: { <column key>: value }. Keys must be columns of this board; the board's group column is set through
// groupId instead. Each value is checked against its column type.
// skipDefaults (creates only): column keys that get NO default here — the columns a conversion is converting (O10,
// conversion/write-guard.js prepareNewRecords decides what happens to them).
function recordValues(values, board, { creating, skipDefaults = null }) {
  if (!isObject(values)) fail("values must be an object keyed by column key.");
  const entries = Object.entries(values);
  if (entries.length > LIMITS.recordFields) fail("values has too many fields.");
  const columns = new Map(board.columns.map((c) => [c.key, c]));
  const groupKey = groupColumnOf(board.columns)?.key;
  const clean = {};
  for (const [key, value] of entries) {
    if (!isSafeKey(key)) fail("values contains a field name that is not allowed.");
    const column = columns.get(key);
    if (!column) fail(`"${key.slice(0, 40)}" is not a column of this board.`);
    if (key === groupKey) fail(`Set the record's group with groupId, not values.${key}.`);
    checkValue(column, value);
    // Link / Email / Phone: scheme and format rules on every new write (validation/record-values.js); other types unchanged.
    const stored = typedValue(column, value);
    if (column.required && !hasValue(stored)) fail(`${column.label || column.key} is required.`);
    clean[key] = stored;
  }
  if (creating) {
    // Like the frontend: columns without a value start with their default (checkboxes start unticked).
    for (const column of board.columns) {
      if (column.key === groupKey || clean[column.key] !== undefined || skipDefaults?.has(column.key)) continue;
      // People and multi-select Dropdown cells start as an empty list (or their default as a one-item list).
      clean[column.key] = column.type === "checkbox" ? false : isMultiColumn(column) ? valueList(column.defaultValue) : column.defaultValue ?? "";
      if (column.required && !hasValue(clean[column.key])) fail(`${column.label || column.key} is required.`);
    }
  }
  return clean;
}

function groupIdFor(value, board) {
  if (value === null) return null;
  if (typeof value !== "string" || !board.groups.some((g) => g.id === value)) fail("groupId must be one of this board's group IDs, or null.");
  return value;
}

function recordCreate(raw, board, { skipDefaults = null } = {}) {
  const body = requireBody(raw);
  allowOnly(body, ["values", "groupId", "position", "archived", "pinned"], "the record");
  if (body.values === undefined) fail(`values is required and must include ${PRIMARY_KEY}.`);
  return {
    values: recordValues(body.values, board, { creating: true, skipDefaults }),
    groupId: body.groupId === undefined ? null : groupIdFor(body.groupId, board),
    position: body.position === undefined ? undefined : finiteNumber(body.position, "position", POSITION),
    archived: body.archived === undefined ? false : bool(body.archived, "archived"),
    pinned: body.pinned === undefined ? false : bool(body.pinned, "pinned")
  };
}

function recordPatch(raw, board) {
  const body = requireBody(raw);
  allowOnly(body, ["expectedVersion", "values", "groupId", "position", "archived", "pinned"], "the record update");
  const expectedVersion = version(body.expectedVersion);
  const change = {};
  if (body.values !== undefined) {
    change.values = recordValues(body.values, board, { creating: false });
    if (!Object.keys(change.values).length) delete change.values;
  }
  if (body.groupId !== undefined) change.groupId = groupIdFor(body.groupId, board);
  if (body.position !== undefined) change.position = finiteNumber(body.position, "position", POSITION);
  if (body.archived !== undefined) change.archived = bool(body.archived, "archived");
  if (body.pinned !== undefined) change.pinned = bool(body.pinned, "pinned");
  if (!Object.keys(change).length) fail("Send at least one field to change.");
  return { expectedVersion, change };
}

// ---- Record listing: limit, cursor, an allowlisted sort, and a few exact filters.
const RECORD_SORTS = Object.freeze({ position: "position", createdAt: "createdAt", updatedAt: "updatedAt" });
// maxLimit: the plain list (keyset order on an index), which the browser reads a whole board with in few round trips.
// maxFilteredLimit: lists with filter, orderBy, q or group, whose sorting and matching cost grows with the page.
const PAGE = Object.freeze({ defaultLimit: 50, maxLimit: 1000, maxFilteredLimit: 200, maxIds: 100 });

// A filter applied to a list, a count or Quick counts: values longer than a saved filter's 500 characters are matched exactly
// (an older view's long status / person setting), bounded by the parameter's 6,000 characters (domain/record-filter.js).
const APPLIED = Object.freeze({ valueMax: recordFilter.QUERY_VALUE_MAX });

// ?filter= and ?orderBy= (JSON, see domain/record-filter.js). Null when neither is given: the list works as it always has.
function parseJsonParam(raw, label) {
  const text = queryString(raw, label);
  if (text === undefined) return undefined;
  if (text.length > recordFilter.MAX.text) fail(`${label} is too long.`);
  try { return JSON.parse(text); } catch { return fail(`${label} is not valid.`); }
}
// ?q=: text anywhere in the record's searchable cells, among all the board's records.
function searchText(query) {
  const raw = queryString(query.q, "q");
  if (raw === undefined) return null;
  const q = raw.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (q.length < 2 || q.length > 100) fail("q must be 2 to 100 characters.");
  return q;
}
function filteredQuery(query, board) {
  const rawFilter = parseJsonParam(query.filter, "filter"), rawOrder = parseJsonParam(query.orderBy, "orderBy"), rawAlso = parseJsonParam(query.also, "also"), q = searchText(query);
  if (rawFilter === undefined && rawOrder === undefined && rawAlso === undefined && q === null && query.group === undefined) return null;
  return {
    filter: rawFilter === undefined ? null : recordFilter.filterForBoard(rawFilter, board, APPLIED),
    also: rawAlso === undefined ? null : recordFilter.filterForBoard(rawAlso, board, APPLIED),
    q,
    orderBy: rawOrder === undefined ? [{ key: "position", dir: "asc", path: "position" }] : recordFilter.orderByForBoard(rawOrder, board),
    // The order as asked for (cursors carry it, so a page after a conversion paused / restored a sort restarts instead of a 400).
    // Same limits as orderByForBoard above: a records list may put pinned first and then four levels (T3).
    requested: rawOrder === undefined ? "position:asc" : recordFilter.orderSignature(recordFilter.cleanOrderBy(rawOrder, { pinnedFirst: true }))
  };
}
// GET /boards/:id/records/count
function recordCountQuery(query, board) {
  allowOnly(query, ["filter", "also", "q", "archived"], "the query");
  const rawFilter = parseJsonParam(query.filter, "filter"), rawAlso = parseJsonParam(query.also, "also"), q = searchText(query);
  const archived = queryString(query.archived, "archived");
  if (archived !== undefined && !["true", "false"].includes(archived)) fail("archived must be true or false.");
  return { filter: rawFilter === undefined ? null : recordFilter.filterForBoard(rawFilter, board, APPLIED), also: rawAlso === undefined ? null : recordFilter.filterForBoard(rawAlso, board, APPLIED), q, archived: archived === "true" };
}

// GET /boards/:id/records/facets (domain/record-facets.js): the count query's conditions plus keys, search and limit.
function recordFacetQuery(query, board) {
  allowOnly(query, ["keys", "filter", "also", "q", "archived", "search", "limit"], "the query");
  const columns = facets.facetKeys(queryString(query.keys, "keys"), board);
  const { search, limit } = facets.facetOptions(query, columns);
  const { keys: _keys, search: _search, limit: _limit, ...rest } = query;
  return { columns, search, limit, ...recordCountQuery(rest, board) };
}

function recordListQuery(query, board) {
  allowOnly(query, ["limit", "cursor", "sort", "dir", "groupId", "status", "archived", "ids", "filter", "also", "orderBy", "q", "group"], "the query");
  const rawLimit = queryString(query.limit, "limit");
  let limit = PAGE.defaultLimit;
  if (rawLimit !== undefined) {
    if (!/^\d{1,6}$/.test(rawLimit) || Number(rawLimit) < 1) fail(`limit must be a whole number from 1 to ${PAGE.maxLimit}.`);
    limit = Number(rawLimit);
    if (limit > PAGE.maxLimit) fail(`limit can be at most ${PAGE.maxLimit}.`);
  }
  const sortName = queryString(query.sort, "sort") ?? "position";
  if (!Object.hasOwn(RECORD_SORTS, sortName)) fail(`sort must be one of: ${Object.keys(RECORD_SORTS).join(", ")}.`);
  const dir = queryString(query.dir, "dir") ?? "asc";
  if (!["asc", "desc"].includes(dir)) fail("dir must be asc or desc.");
  const filter = {};
  const groupId = queryString(query.groupId ?? query.group, "groupId");
  if (groupId !== undefined) filter.groupId = groupId === "none" ? null : groupIdFor(groupId, board);
  const status = queryString(query.status, "status");
  if (status !== undefined) {
    const statusColumn = board.columns.find((c) => c.type === "status");
    if (!statusColumn) fail("This board has no status column to filter by.");
    filter.status = { key: statusColumn.key, value: text(status, "status", { max: 200, trim: false }) };
  }
  const idList = queryString(query.ids, "ids");
  if (idList !== undefined) {
    const ids = idList.split(",");
    if (!ids.length || ids.length > PAGE.maxIds || ids.some((id) => !/^[0-9a-f]{24}$/.test(id))) fail(`ids must be up to ${PAGE.maxIds} record IDs.`);
    filter.ids = ids.map((id) => new ObjectId(id));
  }
  const archived = queryString(query.archived, "archived");
  if (archived !== undefined) {
    if (!["true", "false"].includes(archived)) fail("archived must be true or false.");
    filter.archived = archived === "true";
  }
  const filtered = filteredQuery(query, board);
  if (filtered) {
    if (limit > PAGE.maxFilteredLimit) fail(`limit can be at most ${PAGE.maxFilteredLimit} with filter, orderBy, q or group.`);
    if (query.sort !== undefined || query.dir !== undefined) fail("Use orderBy, not sort and dir, with a filter.");
    const cursor = queryString(query.cursor, "cursor");
    if (filter.groupId !== undefined) filtered.groupId = filter.groupId;
    return { limit, filtered: { ...filtered, archived: filter.archived ?? false, after: cursor === undefined ? null : recordFilter.decodeCursor(cursor, filtered.orderBy, filtered.requested) } };
  }
  const sort = { field: RECORD_SORTS[sortName], name: sortName, dir };
  const cursorText = queryString(query.cursor, "cursor");
  const after = cursorText === undefined ? null : decodeCursor(cursorText, sort);
  return { limit, sort, filter, after };
}

// Opaque cursor: base64url JSON of the last item's sort value and ID, bound to the sort it was made for.
function encodeCursor(sort, value, id) {
  return Buffer.from(JSON.stringify({ s: sort.name, d: sort.dir, v: value instanceof Date ? value.toISOString() : value, id: id.toHexString() })).toString("base64url");
}

function decodeCursor(textValue, sort) {
  const invalid = () => fail("cursor is not valid for this list. Start again from the first page.");
  if (textValue.length > 500 || !/^[A-Za-z0-9_-]+$/.test(textValue)) invalid();
  let data;
  try { data = JSON.parse(Buffer.from(textValue, "base64url").toString("utf8")); } catch { invalid(); }
  if (!isObject(data) || data.s !== sort.name || data.d !== sort.dir || typeof data.id !== "string") invalid();
  let id;
  try { id = parseId(data.id); } catch { invalid(); }
  let value;
  if (sort.field === "position") {
    if (typeof data.v !== "number" || !Number.isFinite(data.v)) invalid();
    value = data.v;
  } else {
    if (typeof data.v !== "string" || Number.isNaN(Date.parse(data.v))) invalid();
    value = new Date(data.v);
  }
  return { value, id };
}

// ---- Stage 11: schema changes, board move, batch records, activity paging
const BATCH_MAX = 5000;

function boardMove(raw) {
  const body = requireBody(raw);
  allowOnly(body, ["expectedVersion", "workspaceId"], "the board move");
  return { expectedVersion: version(body.expectedVersion), workspaceId: parseId(body.workspaceId, "workspaceId") };
}

// A deleted column's ID is never given to another column, so an old reference can't silently read different data. Undo re-adds the same
// column: the same ID and type, soon after deleting it (the undo history lives only in an open browser tab).
const RESTORE_WINDOW_MS = 24 * 60 * 60 * 1000;
function assertNotRetired(board, column, { restoring = false } = {}) {
  const retired = board.retiredColumns?.find((r) => r.key === column.key);
  if (!retired) return;
  if (restoring && retired.type === column.type && Date.now() - new Date(retired.at).getTime() < RESTORE_WINDOW_MS) return;
  fail(`The ID "${column.key}" belonged to a deleted column and can't be used again.`);
}

function columnAdd(raw, board) {
  const body = requireBody(raw);
  allowOnly(body, ["expectedVersion", "column", "index", "copyFrom"], "the new column");
  const expectedVersion = version(body.expectedVersion);
  const column = normalizeColumn(body.column, "The new column");
  if (board.columns.some((c) => c.key === column.key)) fail(`Column key "${column.key}" already exists on this board.`);
  assertNotRetired(board, column, { restoring: true });
  if (board.columns.length >= LIMITS.columns) fail(`A board can have at most ${LIMITS.columns} columns.`);
  let index = board.columns.length;
  if (body.index !== undefined) {
    if (!Number.isSafeInteger(body.index) || body.index < 1 || body.index > board.columns.length) fail("index must place the column after the Item column.");
    index = body.index;
  }
  let copyFrom;
  if (body.copyFrom !== undefined) {
    copyFrom = board.columns.find((c) => c.key === body.copyFrom);
    if (!copyFrom) fail("copyFrom must be an existing column key.");
  }
  // Display settings (G3): stored apart from the column (board.columnSettings); null / not sent = none.
  return { expectedVersion, column, index, copyFrom, settings: incomingSettings(body.column, column.type) ?? null };
}

function columnType(raw) {
  const body = requireBody(raw);
  allowOnly(body, ["expectedVersion", "type", "multiple", "previewToken"], "the type change");
  if (!COLUMN_TYPES.includes(body.type)) fail("type is not a supported column type.");
  if (body.multiple !== undefined && typeof body.multiple !== "boolean") fail("multiple must be true or false.");
  // previewToken (optional): from the dry run; the change is refused (409) if the column's values changed since.
  if (body.previewToken !== undefined && (typeof body.previewToken !== "string" || !/^[0-9a-f]{32}$/.test(body.previewToken))) fail("previewToken must be the token returned by the dry run.");
  return { expectedVersion: version(body.expectedVersion), type: body.type, multiple: body.multiple === true, ...(body.previewToken !== undefined ? { previewToken: body.previewToken } : {}) };
}

function columnOptions(raw) {
  const body = requireBody(raw);
  allowOnly(body, ["expectedVersion", "items"], "the options change");
  if (!Array.isArray(body.items) || body.items.length > LIMITS.options) fail(`items must be a list of at most ${LIMITS.options} options.`);
  const items = body.items.map((item, index) => {
    if (!isObject(item)) fail(`Option ${index + 1} must be an object.`);
    allowOnly(item, ["from", "to", "color"], `option ${index + 1}`);
    const from = item.from === undefined || item.from === null ? null : text(item.from, `The original text of option ${index + 1}`, { max: LIMITS.optionLength, trim: false });
    const clean = { from, to: text(item.to ?? "", `Option ${index + 1}`, { max: LIMITS.optionLength, trim: false }) };
    if (item.color !== undefined) clean.color = color(item.color, `The colour of option ${index + 1}`);
    return clean;
  });
  return { expectedVersion: version(body.expectedVersion), items };
}

function batchList(body, field, label) {
  if (!Array.isArray(body[field]) || !body[field].length) fail(`${field} must be a non-empty list.`);
  if (body[field].length > BATCH_MAX) fail(`At most ${BATCH_MAX} ${label} can be sent at once.`);
  return body[field];
}

function recordBatchCreate(raw, board, { skipDefaults = null } = {}) {
  const body = requireBody(raw);
  allowOnly(body, ["records"], "the batch");
  return batchList(body, "records", "records").map((item, index) => { try { return recordCreate(item, board, { skipDefaults }); } catch (error) { error.message = `Record ${index + 1}: ${error.message}`; throw error; } });
}

function uniqueIds(items) {
  const seen = new Set();
  for (const item of items) { const key = item.id.toHexString(); if (seen.has(key)) fail("The same record appears twice in the batch."); seen.add(key); }
  return items;
}

function recordBatchUpdate(raw, board) {
  const body = requireBody(raw);
  allowOnly(body, ["items"], "the batch");
  return uniqueIds(batchList(body, "items", "records").map((item, index) => {
    try {
      if (!isObject(item)) fail("must be an object.");
      const { id, ...rest } = item;
      return { id: parseId(id, "id"), ...recordPatch(rest, board) };
    } catch (error) { error.message = `Record ${index + 1}: ${error.message}`; throw error; }
  }));
}

function recordBatchDelete(raw) {
  const body = requireBody(raw);
  allowOnly(body, ["records"], "the batch");
  return uniqueIds(batchList(body, "records", "records").map((item, index) => {
    if (!isObject(item)) fail(`Record ${index + 1} must be an object.`);
    allowOnly(item, ["id", "expectedVersion"], `record ${index + 1}`);
    return { id: parseId(item.id, "id"), expectedVersion: version(item.expectedVersion) };
  }));
}

function dryRunParam(query, allowed = []) {
  allowOnly(query, ["dryRun", ...allowed], "the query");
  const value = queryString(query.dryRun, "dryRun") ?? "false";
  if (!["true", "false"].includes(value)) fail("dryRun must be true or false.");
  return value === "true";
}

function activityQuery(query) {
  allowOnly(query, ["limit"], "the query");
  const raw = queryString(query.limit, "limit");
  if (raw === undefined) return { limit: 50 };
  if (!/^\d{1,4}$/.test(raw) || Number(raw) < 1 || Number(raw) > 200) fail("limit must be a whole number from 1 to 200.");
  return { limit: Number(raw) };
}

module.exports = { recordFacetQuery, recordCountQuery, boardMove, columnAdd, columnType, columnOptions, recordBatchCreate, recordBatchUpdate, recordBatchDelete, dryRunParam, activityQuery, BATCH_MAX, workspaceCreate, workspacePatch, boardCreate, boardPatch, recordCreate, recordPatch, recordListQuery, encodeCursor, decodeCursor, RECORD_SORTS, PAGE };
