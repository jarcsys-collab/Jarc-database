// Create API key, Read and write records: the board picker states which boards the person can give write access to (the server's
// /options canWrite), and the write choice explains why it is unavailable in words, never as a bare code. Loaded in a VM with a
// minimal view (no browser), like tests/api-tokens-reachless-ui.test.js; the real app is in tests/api-keys-center-ui.test.js.
// Synthetic names and IDs only.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path"), vm = require("vm");

const SITE = process.env.WIZARD_SITE_DIR || path.join(__dirname, "..", "..", "site", "assets");
const read = (file) => fs.readFileSync(path.join(SITE, file), "utf8");
const visibleText = (html) => html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");

function wizard({ access = "read_write", options = OPTIONS, writeAvailable = true, writeReason = null } = {}) {
  const context = { window: {}, document: { querySelector: () => null, querySelectorAll: () => [] }, console, icon: (name) => `<i data-icon="${name}"></i>`, CSS: { escape: (v) => v } };
  vm.createContext(context);
  vm.runInContext(read("ApiTokensPanel.js"), context);
  vm.runInContext("window.ApiTokensPanel = ApiTokensPanel;", context);
  vm.runInContext(read("ApiKeyWizard.js"), context);
  const P = context.window.ApiTokensPanel;
  const p = Object.create(P.prototype);
  const escape = (v) => String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[c]);
  Object.assign(p, { isKeyAdmin: false, canCreateKeys: true, c: { view: { escape }, model: { features: { apiTokens: true }, storage: { adapter: { request() {} } } } } });
  p.readOptions({ workspaces: options, limits: { boardsPerToken: 100, maxLifetimeYears: 5 }, canCreateKeys: true, isKeyAdmin: false, writeAvailable, writeReason, ...(writeAvailable ? { write: { ratePerMinute: 30, maxBodyBytes: 32768 } } : {}) });
  p.wiz = { gen: 1, step: 1, name: "Synthetic", description: "", expires: "", access, selected: new Map(), expanded: new Set(), shown: new Map(), query: "", loadError: "", error: "", busy: false, confirmed: false, dropped: 0 };
  return p;
}
const WS = "a".repeat(24), EDIT = "b".repeat(24), SYNCED = "c".repeat(24);
const OPTIONS = [{ id: WS, name: "Synthetic Workspace", archived: false, boards: [{ id: EDIT, name: "Editable Board", archived: false, canWrite: true }, { id: SYNCED, name: "Synchronized Board", archived: false, canWrite: false }] }];
const boxFor = (html, id) => (html.match(new RegExp(`<label[^>]*>\\s*<input[^>]*value="${id}"[^>]*>[\\s\\S]*?</label>`)) || [""])[0];

test("write key: a board the person can't give write access to is shown, marked and not selectable; an editable one is", () => {
  const p = wizard();
  const html = p.workspaceSectionHtml(OPTIONS[0], OPTIONS[0].boards, true);
  const synced = boxFor(html, SYNCED), editable = boxFor(html, EDIT);
  assert.ok(synced, "the non-writable board is still listed (never silently dropped)");
  assert.match(synced, /\sdisabled/, "its checkbox is disabled for a write key");
  assert.match(visibleText(synced), /Read only for you/i, "the reason is written out");
  assert.doesNotMatch(editable, /\sdisabled/, "an editable board stays selectable");
  assert.doesNotMatch(visibleText(editable), /Read only for you/i);
});

test("write key: Select all takes only the boards that can be written; a read key selects every board", () => {
  const w = wizard();
  assert.deepEqual(w.selectableBoards(OPTIONS[0]).map((b) => b.id), [EDIT]);
  const r = wizard({ access: "read" });
  assert.deepEqual(r.selectableBoards(OPTIONS[0]).map((b) => b.id), [EDIT, SYNCED]);
  const html = r.workspaceSectionHtml(OPTIONS[0], OPTIONS[0].boards, true);
  assert.doesNotMatch(boxFor(html, SYNCED), /\sdisabled/, "read keys: every listed board is selectable");
});

test("switching to write removes boards that can't be written from the selection, and says how many", () => {
  const p = wizard();
  p.wiz.selected.set(EDIT, WS); p.wiz.selected.set(SYNCED, WS);
  p.pruneSelection();
  assert.deepEqual([...p.wiz.selected.keys()], [EDIT]);
  assert.equal(p.wiz.notWritable, 1);
});

test("the write choice explains a server refusal code in words (writeReason is a code, e.g. WRITE_DISABLED)", () => {
  const off = wizard({ writeAvailable: false, writeReason: "WRITE_DISABLED" }).writeState();
  assert.equal(off.enabled, false);
  assert.doesNotMatch(off.reason, /WRITE_DISABLED/, "never the bare code");
  assert.match(off.reason, /^Not available: write access is switched off/i);
  const other = wizard({ writeAvailable: false, writeReason: "Write access is paused while a synthetic review is under way." }).writeState();
  assert.match(other.reason, /^Not available: Write access is paused/, "prose from the server is still shown as it is");
});
