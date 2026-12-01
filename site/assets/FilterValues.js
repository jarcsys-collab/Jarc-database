// T2 Quick filters: which values a column offers, how a choice is kept in the board's one filter, and the counts.
// Browser script (window.FilterValues); also exported for Node tests (module.exports). Pure functions of a BoardModel.
//
//   Choosing values (OR within a column, AND across columns: a JARC design decision): a column's quick choice is ONE top-level
//   condition of the view's AND filter:
//     choices, people, text, number, group   { key, cmp: "in", values }            ("" = Blank: an empty cell, empty lists too)
//     checkbox                               { key, cmp: "checked" | "unchecked" } (both or neither = no condition)
//     date                                   { key, cmp: "datePreset", values: [period] } or { key, cmp: "in", values: [""] },
//                                            several → a group { op: "or", rules: [...] } of those, on that column only
//   Anything else (a top-level "or", other comparisons, mixed groups) is never edited here and never dropped: it shows as
//   "+ N advanced conditions". A period is an existing datePreset, so a saved choice stays relative ("today" moves daily).
//
//   Counts (facets): a column's counts include every OTHER column's conditions but not its own (as the server does,
//   domain/record-facets.js). They are worked out here ONLY when the board's complete set of records is loaded for this reader
//   (state "full", or local mode): every record of a board is readable by anyone who may open it (access is per board), so the
//   loaded set is the complete authorized set. A board loaded in steps (state "partial") asks the server; anything in between
//   ("cached" copy, still loading) shows no counts until it settles: never counts of part of a board.
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.FilterValues = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  // The server's (domain/record-facets.js).
  const DATE_BUCKETS = Object.freeze(["yesterday", "today", "tomorrow", "lastWeek", "thisWeek", "nextWeek", "lastMonth", "thisMonth", "nextMonth"]);
  const BUCKET_LABELS = Object.freeze({ yesterday: "Yesterday", today: "Today", tomorrow: "Tomorrow", lastWeek: "Last week", thisWeek: "This week", nextWeek: "Next week", lastMonth: "Last month", thisMonth: "This month", nextMonth: "Next month", "": "Blank" });
  // Shown in this order by default (plan §6): labels, people, choices, checkbox, date, group, then text and number.
  const TYPE_ORDER = Object.freeze(["status", "priority", "owner", "dropdown", "checkbox", "date", "group", "text", "email", "phone", "link", "number"]);
  const MAX_KEYS = 8;
  const isBlank = (v) => v === undefined || v === null || v === "" || (Array.isArray(v) && !v.length);

  function quickColumns(model) {
    const cols = (model.board?.columns || []).filter((c) => TYPE_ORDER.includes(c.type));
    return cols.map((c, i) => ({ c, i })).sort((a, b) => TYPE_ORDER.indexOf(a.c.type) - TYPE_ORDER.indexOf(b.c.type) || a.i - b.i).map((x) => x.c);
  }
  const columnOf = (model, key) => (model.board?.columns || []).find((c) => c.key === key) || null;

  // One rule as a quick choice of this column: its values, or null when only Advanced can show it.
  function ruleChoice(rule, column) {
    if (!rule || rule.key !== column.key) return null;
    if (column.type === "checkbox") return rule.cmp === "checked" ? ["true"] : rule.cmp === "unchecked" ? ["false"] : null;
    if (column.type === "date") {
      if (rule.cmp === "datePreset" && rule.values?.length === 1 && DATE_BUCKETS.includes(rule.values[0])) return [rule.values[0]];
      if (rule.cmp === "in" && rule.values?.length === 1 && rule.values[0] === "") return [""];
      return null;
    }
    return rule.cmp === "in" && Array.isArray(rule.values) ? rule.values.map(String) : null;
  }
  function groupChoice(group, column) {
    if (column.type !== "date" || group?.op !== "or" || (group.groups || []).length || !(group.rules || []).length) return null;
    const out = [];
    for (const r of group.rules) { const v = ruleChoice(r, column); if (!v) return null; out.push(...v); }
    return [...new Set(out)];
  }
  // The column's quick choice in the view's filter: { values, at: { kind: "rule" | "group", index } } or null.
  function selectionPart(model, key) {
    const f = model.viewFilter, column = columnOf(model, key);
    if (!f || !column || model.quickEditable === false) return null;
    const rules = f.rules || [], groups = f.groups || [];
    for (let i = 0; i < rules.length; i += 1) { const v = ruleChoice(rules[i], column); if (v) return { values: v, at: { kind: "rule", index: i } }; }
    for (let i = 0; i < groups.length; i += 1) { const v = groupChoice(groups[i], column); if (v) return { values: v, at: { kind: "group", index: i } }; }
    return null;
  }
  function selection(model, key) {
    const part = selectionPart(model, key), list = [...(part?.values || [])], column = columnOf(model, key);
    // Older separate settings (kept only on boards that couldn't turn them into rules) still count as chosen.
    if (column && column === model.statusColumn && model.status && model.status !== "All" && !list.includes(model.status)) list.push(model.status);
    if (column && column === model.ownerColumn && model.personFilter && !list.includes(model.personFilter)) list.push(model.personFilter);
    return list;
  }
  // The condition(s) for a choice: { rule } or { group } or null (nothing chosen).
  function partFor(column, values) {
    const list = [...new Set((values || []).map(String))];
    if (!list.length) return null;
    if (column.type === "checkbox") { const t = list.includes("true"), f = list.includes("false"); return t === f ? null : { rule: { key: column.key, cmp: t ? "checked" : "unchecked" } }; }
    if (column.type === "date") {
      const rules = list.filter((v) => v === "" || DATE_BUCKETS.includes(v)).map((v) => (v === "" ? { key: column.key, cmp: "in", values: [""] } : { key: column.key, cmp: "datePreset", values: [v] }));
      if (!rules.length) return null;
      return rules.length === 1 ? { rule: rules[0] } : { group: { op: "or", rules } };
    }
    return { rule: { key: column.key, cmp: "in", values: list } };
  }
  // Replaces the column's quick choice (in place, so the order of conditions stays). Returns "" or why it can't.
  function setSelection(model, key, values) {
    const column = columnOf(model, key);
    if (!column) return "This column no longer exists.";
    if (model.quickEditable === false) return "These conditions match any of them, so they can only be changed in Advanced filters.";
    // An older view's status / person setting longer than a condition can hold (500 characters) stays a setting of its own and
    // still applies exactly; choosing here would replace it, so it is never dropped silently: clear it first.
    if (model.constructor.longLegacy?.(model, column)) return "This view has a saved condition on this column that is too long to show here. Use Clear filters first if you want to replace it.";
    const f = model.viewFilter, rules = [...(f?.rules || [])], groups = [...(f?.groups || [])], part = selectionPart(model, key), next = partFor(column, values);
    if (part?.at.kind === "rule") rules.splice(part.at.index, 1); else if (part?.at.kind === "group") groups.splice(part.at.index, 1);
    if (next?.rule) { if (part?.at.kind === "rule") rules.splice(part.at.index, 0, next.rule); else rules.push(next.rule); }
    if (next?.group) { if (part?.at.kind === "group") groups.splice(part.at.index, 0, next.group); else groups.push(next.group); }
    const node = model.constructor.filterNode("and", rules, groups), error = model.constructor.filterLimitError(node);
    if (error) return error;
    if (column === model.statusColumn) model.status = "All";
    if (column === model.ownerColumn) model.personFilter = "";
    model.setViewFilter(node);
    return "";
  }
  function toggle(model, key, value) {
    const now = selection(model, key), on = now.includes(value);
    return setSelection(model, key, on ? now.filter((v) => v !== value) : [...now, value]);
  }
  // How many conditions the quick panel shows as choices (the rest is "+ N advanced conditions").
  function quickLeafCount(model) {
    let n = 0;
    for (const c of quickColumns(model)) { const p = selectionPart(model, c.key); if (p) n += p.at.kind === "group" ? (model.viewFilter.groups[p.at.index].rules || []).length : 1; }
    return n;
  }

  // Conditions the panel can't show as choices (other comparisons, groups, a deleted column's): "+ N advanced conditions".
  function advancedCount(model) {
    const live = model.liveViewFilter; if (!live) return 0;
    let n = 0; const walk = (x) => { n += (x.rules || []).length; (x.groups || []).forEach(walk); }; walk(live);
    return Math.max(0, n - quickLeafCount(model));
  }

  // ---- The conditions without one column's own (the same reading as the server) ----------------------------------------
  function keysOf(node) { const out = new Set(); const walk = (n) => { for (const r of n?.rules || []) out.add(r.key); (n?.groups || []).forEach(walk); }; walk(node); return out; }
  function withoutOwn(filter, key) {
    if (!filter) return null;
    const parts = (filter.rules || []).length + (filter.groups || []).length;
    if (filter.op === "or" && parts > 1) return filter;
    const own = (n) => { const ks = keysOf(n); return ks.size > 0 && [...ks].every((k) => k === key); };
    const rules = (filter.rules || []).filter((r) => r.key !== key), groups = (filter.groups || []).filter((g) => !own(g));
    return rules.length || groups.length ? { op: "and", rules, ...(groups.length ? { groups } : {}) } : null;
  }

  // ---- Counts in the browser (complete boards only) -------------------------------------------------------------------
  // "full": every record of the board is here (or local mode). Anything else asks the server or waits.
  function countSource(model) {
    if (model.viewAccess?.()) return "refused";
    const state = model.boardLoadState?.()?.state || "full";
    if (state === "full") return "local";
    if (state === "partial" && model.storage?.canFilterOnServer) return "server";
    return "pending";
  }
  // The value of one cell as the server counts it: a list of distinct entries ("" = blank).
  function cellValues(column, raw, row, model) {
    if (column.type === "group") { const g = String(row?.[model.groupField] ?? "").trim(); return [g]; }
    if (column.type === "checkbox") return [raw === true || raw === "true" ? "true" : "false"];
    if (Array.isArray(raw)) return raw.length ? [...new Set(raw.map((v) => (v === null || v === undefined ? "" : String(v))))] : [""];
    return [raw === null || raw === undefined ? "" : String(raw)];
  }
  // → { total, facets: { key: { values: [{ value, count }], more: false } }, today } over the loaded rows (state "full").
  function localFacets(model, keys) {
    const B = model.constructor, today = B.today(), base = model.quickBaseRows(), f = model.liveViewFilter;
    const matcher = (node) => { if (!node) return () => true; const resolved = model.resolveFilter(node, today); return (row) => model.matchesFilterNode(row, resolved); };
    const all = matcher(f), out = { total: base.filter(all).length, facets: {}, today };
    for (const key of keys) {
      const column = columnOf(model, key);
      if (!column) continue;
      const rows = base.filter(matcher(withoutOwn(f, key)));
      if (column.type === "date") {
        const ranges = DATE_BUCKETS.map((p) => [p, B.presetRange(p, 0, today)]), n = Object.fromEntries([...DATE_BUCKETS, ""].map((p) => [p, 0]));
        for (const row of rows) { const v = row[key]; if (isBlank(v)) n[""] += 1; if (typeof v === "string") for (const [p, [from, to]] of ranges) if (v >= from && v <= to) n[p] += 1; }
        out.facets[key] = { values: [...DATE_BUCKETS, ""].map((p) => ({ value: p, count: n[p] })), more: false };
        continue;
      }
      const n = new Map();
      for (const row of rows) for (const v of cellValues(column, row[key], row, model)) n.set(v, (n.get(v) || 0) + 1);
      // A value longer than a filter can name (500 characters) is counted on its own, whole, and marked truncated as the server
      // marks it: listed with its count but never offered as a choice (the server would refuse the condition anyway).
      const valueMax = B.FILTER_LIMITS?.value ?? 500;
      let values = [...n].map(([value, count]) => (value.length > valueMax ? { value, count, truncated: true } : { value, count }));
      if (column.type === "checkbox") values = ["true", "false"].map((v) => ({ value: v, count: n.get(v) || 0 }));
      else values.sort((a, b) => (b.value === "") - (a.value === "") || b.count - a.count || (a.value < b.value ? -1 : a.value > b.value ? 1 : 0));
      out.facets[key] = { values, more: false };
    }
    return out;
  }

  return { DATE_BUCKETS, BUCKET_LABELS, TYPE_ORDER, MAX_KEYS, quickColumns, selection, selectionPart, setSelection, toggle, partFor, ruleChoice, groupChoice, quickLeafCount, advancedCount, withoutOwn, countSource, localFacets, cellValues, isBlank };
});
