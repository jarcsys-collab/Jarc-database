// G4 conversion UI (site/assets/ConversionPanel.js) in Node: the unchanged browser files in a vm context with a stub view and
// a scripted server. Preview dialog (counts, escaping, API confirmation), start with the preview token, the progress bar
// (states, Cancel / Resume rules while switched off), the finished toast with Undo, the undo dialog, error texts, and the
// 409 COLUMN_CONVERTING message for cell edits (StorageService). Synthetic values only.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path"), vm = require("vm");
const { memoryStorage } = require("./support/browser-model");

const ASSETS = path.resolve(__dirname, "..", "..", "site", "assets");
const read = (file) => fs.readFileSync(path.join(ASSETS, file), "utf8");
const json = (status, body) => ({ ok: status >= 200 && status < 300, status, headers: { get: () => null }, json: async () => body });
const escape = (v) => String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function element(tag = "div") {
  const el = { tag, id: "", className: "", dataset: {}, attrs: {}, innerHTML: "", style: {}, listeners: {}, removed: false, children: [],
    setAttribute(k, v) { this.attrs[k] = v; }, addEventListener(t, f) { this.listeners[t] = f; }, remove() { this.removed = true; doc.bar = null; },
    querySelector(sel) { return sel === ".conversion-progress span" ? (this.span ??= { style: {} }) : null; } };
  return el;
}
let doc;
function setup({ features = { columnConversion: { enabled: true } }, responses = {} } = {}) {
  const calls = [], listeners = {};
  const overlay = { innerHTML: "" };
  doc = { bar: null, checkbox: null };
  const window = { location: { search: "", origin: "http://jarc.invalid" }, localStorage: memoryStorage(), sessionStorage: memoryStorage(), dispatched: [], dispatchEvent(e) { this.dispatched.push(e); }, addEventListener(t, f) { listeners[t] = f; } };
  const document = {
    querySelector: (sel) => (sel === "#overlay-root" ? overlay : sel === '#overlay-root [data-action="conversion-api-confirm"]' ? doc.checkbox : sel === '#overlay-root [data-action="conversion-start"]' ? (doc.start ??= { disabled: true }) : null),
    querySelectorAll: () => [], getElementById: (id) => (id === "conversion-status" ? doc.bar : null),
    createElement: (tag) => element(tag), body: { appendChild: (el) => { doc.bar = el; }, classList: { add() {}, remove() {}, toggle() {} } }
  };
  const timers = [];
  const context = vm.createContext({ window, document, console, URL, URLSearchParams, AbortController, structuredClone, Intl, Date, encodeURIComponent, setTimeout: (f, ms) => { if (ms === 1500) timers.push(f); return timers.length; } /* only the panel's polls, not request time-outs */, clearTimeout() {}, CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } } });
  vm.runInContext(read("StorageService.js").replace("window.jarcStorage = new StorageService(StorageService.createAdapter());", ""), context, { filename: "StorageService.js" });
  vm.runInContext(`${read("ConversionPanel.js")}\nglobalThis.ConversionPanel = ConversionPanel; globalThis.StorageError = window.StorageError;`, context, { filename: "ConversionPanel.js" });
  const http = new window.ApiAdapter({ baseUrl: "/api/v1", fetch: async (url, init) => {
    const key = `${init.method} ${url.replace("/api/v1", "")}`; calls.push({ key, body: init.body ? JSON.parse(init.body) : undefined });
    const r = typeof responses[key] === "function" ? responses[key]() : responses[key];
    return r ? json(r[0], r[1]) : json(404, { error: { code: "NOT_FOUND" } });
  } });
  const seen = { messages: [], refused: [], checkFailed: [], toasts: [], closed: 0 };
  const view = {
    escape, attr: escape, setBusy() {}, closeOverlay() { seen.closed += 1; overlay.innerHTML = ""; },
    showMessage: (title, text) => seen.messages.push({ title, text }), showConversionRefused: (o) => seen.refused.push(o), showConversionCheckFailed: (o) => seen.checkFailed.push(o),
    toast: (message, action) => { seen.toasts.push({ message, action }); return { dataset: {} }; }
  };
  const board = { id: "b1", columns: [{ key: "kind", label: "Kind <b>x</b>", type: "dropdown" }] };
  const model = { features, board, screen: "board", storage: { adapter: { http, boards: new Map([["b1", { columnState: null }]]) } }, columnType: (t) => ({ dropdown: { label: "Dropdown" }, number: { label: "Number" }, text: { label: "Text" } })[t] || null, whenSaved: async () => {} };
  const controller = { model, view, changeColumnType: (...a) => seen.messages.push({ fallback: a }) };
  const panel = new context.ConversionPanel(controller);
  return { panel, calls, overlay, seen, window, timers, model, StorageError: context.StorageError, ApiAdapter: window.ApiAdapter, flush: async () => { while (timers.length) await timers.shift()(); } };
}
const PREVIEW = { allowed: true, summary: { total: 1200, changed: 900, unchanged: 300, refused: 0 }, previewToken: "ab".repeat(16), boardVersion: 7, engine: { seconds: 42 }, apiImpact: { level: "none", activeTokens: 0 } };
const job = (over = {}) => ({ id: "j1", kind: "convert", state: "grace", columnKey: "kind", to: "dropdown_multiple", from: "dropdown", percent: 0, counts: { changed: 900 }, cancellable: true, resumable: false, ...over });

describe("ConversionPanel", () => {
  test("available only while /features says the engine is on", () => {
    assert.equal(setup().panel.available(), true);
    assert.equal(setup({ features: {} }).panel.available(), false);
  });

  test("plan 21 §3: on a board that isn't listed the engine's refusal sends this change to S0-A; the engine stays on for other boards", async () => {
    const caps = { items: [], enabled: false, boardListed: false, canControl: true, typeChange: { engine: false, legacyMaxRecords: 2000, legacyTooLarge: false } };
    for (const code of ["CONVERSION_DISABLED", "CONVERSION_FORBIDDEN"]) {
      const t = setup({ responses: { "GET /boards/b1/conversions": [200, caps], "POST /boards/b1/columns/kind/conversions/preview": [code === "CONVERSION_DISABLED" ? 503 : 403, { error: { code, message: "x" } }] } });
      await t.panel.open(t.model.board.columns[0], "number", false);
      assert.deepEqual(t.seen.messages, [{ fallback: ["kind", "number", false] }], `${code}: S0-A for this change`);
      assert.equal(t.model.features.columnConversion?.enabled, true, `${code}: not switched off for other boards`);
      assert.equal(t.panel.engineFor("b1"), false); assert.equal(t.panel.engineFor("other"), null);
      assert.deepEqual(t.model.conversionCaps.b1, caps.typeChange, "capabilities for Change type");
      assert.equal(t.seen.checkFailed.length, 0, "no refusal dialog");
    }
    // A listed board whose person lacks the right: the refusal is shown (no S0-A fallback).
    const t = setup({ responses: { "GET /boards/b1/conversions": [200, { ...caps, enabled: true, boardListed: true, canControl: false }], "POST /boards/b1/columns/kind/conversions/preview": [403, { error: { code: "CONVERSION_FORBIDDEN", message: "x" } }] } });
    await t.panel.open(t.model.board.columns[0], "number", false);
    assert.equal(t.seen.messages.length, 0); assert.equal(t.seen.checkFailed.length, 1);
  });

  test("preview: full-board counts, escaped labels, time estimate; Start sends the token (O9: no board version)", async () => {
    const t = setup({ responses: { "POST /boards/b1/columns/kind/conversions/preview": [200, { preview: PREVIEW }], "GET /boards/b1/conversions": [200, { items: [], canControl: true }], "POST /boards/b1/columns/kind/conversions": [202, { conversion: job() }] } });
    t.panel.boardShown();
    await t.panel.open(t.model.board.columns[0], "dropdown", true);
    // boardShown (switch on) first reads the board's capabilities once (plan 21 §3: engine or S0-A on this board).
    assert.deepEqual(t.calls[0], { key: "GET /boards/b1/conversions", body: undefined });
    assert.deepEqual(t.calls[1], { key: "POST /boards/b1/columns/kind/conversions/preview", body: { type: "dropdown", multiple: true } });
    assert.match(t.overlay.innerHTML, /Checked all 1,200 records/); assert.match(t.overlay.innerHTML, /900 values will be converted/); assert.match(t.overlay.innerHTML, /300 records stay as they are/);
    assert.match(t.overlay.innerHTML, /Kind &lt;b&gt;x&lt;\/b&gt;/); assert.doesNotMatch(t.overlay.innerHTML, /<b>x<\/b>/);
    assert.match(t.overlay.innerHTML, /about 42 seconds/); assert.match(t.overlay.innerHTML, /undo the change for 7 days/);
    await t.panel.onAction("conversion-start", {});
    const start = t.calls.find((c) => c.key === "POST /boards/b1/columns/kind/conversions");
    assert.deepEqual(start.body, { type: "dropdown", multiple: true, previewToken: "ab".repeat(16), previewTotal: 1200 }); // D4: the preview's count, to report records removed since
    assert.ok(t.seen.closed >= 1); assert.ok(doc.bar, "the progress bar appears"); assert.match(doc.bar.innerHTML, /Preparing to convert/);
  });

  test("API keys used recently: Start stays disabled until the tick; the confirmation is sent", async () => {
    const t = setup({ responses: { "POST /boards/b1/columns/kind/conversions/preview": [200, { preview: { ...PREVIEW, apiImpact: { level: "confirm", activeTokens: 2, recentlyUsed: 1 } } }], "GET /boards/b1/conversions": [200, { items: [], canControl: true }], "POST /boards/b1/columns/kind/conversions": [202, { conversion: job() }] } });
    await t.panel.open(t.model.board.columns[0], "number");
    assert.match(t.overlay.innerHTML, /data-action="conversion-start" disabled/); assert.match(t.overlay.innerHTML, /2 active keys, 1 used in the last 30 days/);
    doc.checkbox = { checked: true };
    t.panel.onAction("conversion-api-confirm", doc.checkbox); assert.equal(doc.start.disabled, false);
    await t.panel.onAction("conversion-start", {});
    assert.equal(t.calls.find((c) => c.key === "POST /boards/b1/columns/kind/conversions").body.confirmApiImpact, true);
  });

  test("refused values → the S0-A refusal dialog (no Start); no right → a clear message; switched off meanwhile → the S0-A path", async () => {
    let t = setup({ responses: { "POST /boards/b1/columns/kind/conversions/preview": [200, { preview: { ...PREVIEW, allowed: false, reason: "INCOMPATIBLE_VALUES", incompatible: 3, examples: ["999"] } }], "GET /boards/b1/conversions": [200, { items: [] }] } });
    await t.panel.open(t.model.board.columns[0], "number");
    assert.equal(t.seen.refused.length, 1); assert.equal(t.seen.refused[0].details.incompatible, 3);
    t = setup({ responses: { "POST /boards/b1/columns/kind/conversions/preview": [403, { error: { code: "FRESH_SIGN_IN_REQUIRED" } }] } });
    await t.panel.open(t.model.board.columns[0], "number");
    assert.match(t.seen.checkFailed[0].text, /recent sign-in/); assert.equal(t.seen.checkFailed[0].retry, false);
    t = setup({ responses: { "POST /boards/b1/columns/kind/conversions/preview": [503, { error: { code: "CONVERSION_DISABLED" } }] } });
    await t.panel.open(t.model.board.columns[0], "number");
    // Per board, never for the session (review of 52534a1): this board goes to S0-A, /features stays as it is.
    assert.deepEqual([...t.seen.messages[0].fallback], ["kind", "number", false]); assert.equal(t.model.features.columnConversion?.enabled, true);
    assert.equal(t.panel.engineFor("b1"), false);
  });

  test("a 503 on an unlisted board before its capabilities load stays on that board: a listed board in the same session still converts", async () => {
    const t = setup({ responses: {
      "GET /boards/b1/conversions": [500, { error: { code: "INTERNAL" } }], // capabilities not available for b1
      "POST /boards/b1/columns/kind/conversions/preview": [503, { error: { code: "CONVERSION_DISABLED", message: "x" } }],
      "GET /boards/b2/conversions": [200, { items: [], enabled: true, boardListed: true, canControl: true, typeChange: { engine: true, legacyMaxRecords: 2000, legacyTooLarge: false } }],
      "POST /boards/b2/columns/kind/conversions/preview": [200, { preview: PREVIEW }]
    } });
    await t.panel.open(t.model.board.columns[0], "number");
    assert.deepEqual([...t.seen.messages[0].fallback], ["kind", "number", false], "b1: S0-A");
    assert.equal(t.panel.engineFor("b1"), false);
    assert.equal(t.panel.available(), true, "the engine stays on for the session");
    t.model.board = { id: "b2", columns: [{ key: "kind", label: "Kind", type: "dropdown" }] };
    t.model.storage.adapter.boards.set("b2", { columnState: null });
    assert.notEqual(t.panel.engineFor("b2"), false, "b2 not affected");
    await t.panel.open(t.model.board.columns[0], "dropdown", true);
    assert.match(t.overlay.innerHTML, /Checked all 1,200 records/, "b2: the engine's preview");
    assert.equal(t.panel.engineFor("b2"), true);
    assert.equal(t.seen.messages.length, 1, "no S0-A fallback on b2");
  });

  test("progress: polls to done → toast with Undo → undo dialog → undo job followed", async () => {
    let state = "applying";
    const t = setup({ responses: {
      "GET /boards/b1/conversions/j1": () => [200, { conversion: job({ state, percent: state === "done" ? 100 : 40, undoAvailable: state === "done", undoUntil: "2026-12-04T00:00:00.000Z" }) }],
      "POST /boards/b1/conversions/j1/undo/preview": [200, { preview: { allowed: true, restorable: 899, skipped: 1, newSince: 0, unresolved: 0, boardVersion: 9 } }],
      "POST /boards/b1/conversions/j1/undo": [202, { conversion: job({ id: "u1", kind: "undo", state: "grace" }) }]
    } });
    t.panel.boardShown();
    t.panel.lists.set("b1", { canControl: true });
    t.panel.follow("b1", job({ state: "applying", percent: 10 }), "Kind");
    assert.match(doc.bar.innerHTML, /Converting “Kind” to Dropdown \(several values\)/); assert.match(doc.bar.innerHTML, /data-action="conversion-cancel"/);
    await t.timers.shift()();
    assert.equal(doc.bar.span.style.width, "40%");
    state = "done";
    await t.timers.shift()();
    assert.equal(doc.bar, null, "the bar goes when it finishes");
    const done = t.seen.toasts.at(-1);
    assert.match(done.message, /“Kind” is now Dropdown \(several values\) · 900 values converted/); assert.equal(done.action.label, "Undo");
    await done.action.onClick();
    assert.match(t.overlay.innerHTML, /899 values go back/); assert.match(t.overlay.innerHTML, /1 value was edited since and will be kept/);
    await t.panel.onAction("conversion-undo-confirm", {});
    assert.deepEqual(t.calls.find((c) => c.key === "POST /boards/b1/conversions/j1/undo").body, { expectedVersion: 9 });
    assert.equal(t.panel.track.job.kind, "undo");
  });

  test("paused because switched off: Cancel offered, Resume hidden; a failed job explains that nothing was published", () => {
    const t = setup({ features: {} }); // the switch is off now
    t.panel.boardShown(); t.panel.lists.set("b1", { canControl: true });
    t.panel.follow("b1", job({ state: "paused", switchedOff: true, resumable: true }), "Kind");
    assert.match(doc.bar.innerHTML, /paused: conversions are switched off/); assert.match(doc.bar.innerHTML, /conversion-cancel/); assert.doesNotMatch(doc.bar.innerHTML, /conversion-resume/);
    t.panel.follow("b1", job({ state: "failed", lastError: "VERIFY", resumable: true }), "Kind");
    assert.match(doc.bar.innerHTML, /stopped before finishing \(VERIFY\)\. Nothing was published/);
    const on = setup(); on.panel.boardShown(); on.panel.lists.set("b1", { canControl: true });
    on.panel.follow("b1", job({ state: "paused", switchedOff: true, resumable: true }), "Kind");
    assert.match(doc.bar.innerHTML, /conversion-resume/, "switched on again: Resume");
    const viewer = setup(); viewer.panel.boardShown(); viewer.panel.lists.set("b1", { canControl: false });
    viewer.panel.follow("b1", job({ state: "applying" }), "Kind");
    assert.doesNotMatch(doc.bar.innerHTML, /conversion-cancel/, "viewers see progress only");
  });

  test("a cell edit refused with 409 COLUMN_CONVERTING gets its own message and tells the app to show the conversion", async () => {
    const t = setup();
    const http = new t.ApiAdapter({ baseUrl: "/api/v1", fetch: async () => json(409, { error: { code: "COLUMN_CONVERTING", message: "RAW", details: { columns: ["kind"] } } }) });
    const error = await http.request("PATCH", "/records/r1", "{}").then(() => null, (e) => e);
    assert.equal(error.code, "COLUMN_CONVERTING");
    assert.match(t.StorageError.describe(error.code).message, /being converted to another type/);
    assert.ok(t.window.dispatched.some((e) => e.type === "jarc-column-converting"));
  });
});
