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

function wizard({ access = "read_write", options = OPTIONS, writeAvailable = true, writeReason = null, restricted = false } = {}) {
  const context = { window: {}, document: { querySelector: () => null, querySelectorAll: () => [] }, console, icon: (name) => `<i data-icon="${name}"></i>`, CSS: { escape: (v) => v } };
  vm.createContext(context);
  vm.runInContext(read("ApiTokensPanel.js"), context);
  vm.runInContext("window.ApiTokensPanel = ApiTokensPanel;", context);
  vm.runInContext(read("ApiKeyWizard.js"), context);
  const P = context.window.ApiTokensPanel;
  const p = Object.create(P.prototype);
  const escape = (v) => String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[c]);
  Object.assign(p, { isKeyAdmin: false, canCreateKeys: true, c: { view: { escape }, model: { features: { apiTokens: true }, storage: { adapter: { request() {} } } } } });
  p.readOptions({ workspaces: options, limits: { boardsPerToken: 100, maxLifetimeYears: 5 }, canCreateKeys: true, isKeyAdmin: false, writeAvailable, writeReason, ...(restricted ? { writeBoardsRestricted: true } : {}), ...(writeAvailable ? { write: { ratePerMinute: 30, maxBodyBytes: 32768 } } : {}) });
  Object.defineProperty(p, "testDocument", { value: context.document });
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
  const noCreate = wizard({ writeAvailable: false, writeReason: "API_KEY_CREATION_NOT_PERMITTED" });
  assert.equal(noCreate.writeState().reason, `Not available: ${Object.getPrototypeOf(noCreate).constructor.CODES.API_KEY_CREATION_NOT_PERMITTED.replace(/^Y/, "y")}`, "the same wording as the panel's message");
  assert.match(wizard({ writeAvailable: false, writeReason: "toString" }).writeState().reason, /^Not available: toString$/, "no inherited property is used as a reason");
});

// A refused create after the list changed: Review must never keep a confirmation for boards that were removed.
const refusedWith = (p, nextOptions) => {
  p.wiz.step = 2; p.wiz.confirmed = true; p.wiz.selected.set(EDIT, WS); p.wiz.selected.set(SYNCED, WS);
  let rendered = 0;
  p.renderWizard = () => { rendered += 1; };
  p.refreshOptions = async () => p.readOptions({ workspaces: nextOptions, canCreateKeys: true, isKeyAdmin: false, writeAvailable: true, writeReason: null, write: { ratePerMinute: 30, maxBodyBytes: 32768 } });
  return () => rendered;
};

test("WRITE_NOT_PERMITTED on Review: the list is read again, a now non-writable board is removed and named, Review is left and its confirmation cleared", async () => {
  const p = wizard();
  const renders = refusedWith(p, [{ ...OPTIONS[0], boards: [OPTIONS[0].boards[0], { ...OPTIONS[0].boards[1], canWrite: false }] }]);
  await p.refreshAfterRefusal(1);
  assert.deepEqual([p.wiz.step, p.wiz.confirmed, [...p.wiz.selected.keys()]], [1, false, [EDIT]]);
  assert.match(p.wiz.error, /Synchronized Board/, "the removed board is named");
  assert.equal(renders(), 1, "Boards is drawn again");
  assert.deepEqual([...p.wiz.notWritableNames], ["Synchronized Board"]);
});

test("VALIDATION_ERROR on Review: a board that disappeared is removed and named from the earlier list; nothing removed keeps Review as it was", async () => {
  const p = wizard({ options: [{ ...OPTIONS[0], boards: [OPTIONS[0].boards[0], { ...OPTIONS[0].boards[1], canWrite: true }] }] });
  refusedWith(p, [{ ...OPTIONS[0], boards: [OPTIONS[0].boards[0]] }]);
  await p.refreshAfterRefusal(1);
  assert.deepEqual([p.wiz.step, p.wiz.confirmed, [...p.wiz.selected.keys()]], [1, false, [EDIT]]);
  assert.match(p.wiz.error, /Synchronized Board/);
  assert.deepEqual([...p.wiz.droppedNames], ["Synchronized Board"]);

  const same = wizard({ options: [{ ...OPTIONS[0], boards: [OPTIONS[0].boards[0], { ...OPTIONS[0].boards[1], canWrite: true }] }] });
  const renders = refusedWith(same, [{ ...OPTIONS[0], boards: [OPTIONS[0].boards[0], { ...OPTIONS[0].boards[1], canWrite: true }] }]);
  await same.refreshAfterRefusal(1);
  assert.deepEqual([same.wiz.step, same.wiz.confirmed, same.wiz.selected.size, renders()], [2, true, 2, 0], "an unchanged selection stays confirmed on Review");
  const closed = wizard();
  refusedWith(closed, [{ ...OPTIONS[0], boards: [OPTIONS[0].boards[0]] }]);
  closed.wiz.gen = 2; // the window was opened again meanwhile
  await closed.refreshAfterRefusal(1);
  assert.equal(closed.wiz.selected.size, 2, "a late answer for an earlier window changes nothing");
});

test("the fresh list on opening arrives after Review was confirmed (earlier list): back to Boards, confirmation cleared, boards named", async () => {
  const p = wizard();
  const renders = refusedWith(p, [{ ...OPTIONS[0], boards: [OPTIONS[0].boards[0]] }]);
  p.wizardForm = () => ({});
  await p.refreshWizard(1);
  assert.deepEqual([p.wiz.step, p.wiz.confirmed, [...p.wiz.selected.keys()], renders()], [1, false, [EDIT], 1]);
  assert.match(p.wiz.error, /Your selection changed: “Synchronized Board” was removed/);
  // Nothing removed: Review and its confirmation stay.
  const same = wizard({ options: [{ ...OPTIONS[0], boards: [OPTIONS[0].boards[0], { ...OPTIONS[0].boards[1], canWrite: true }] }] });
  const sameRenders = refusedWith(same, [{ ...OPTIONS[0], boards: [OPTIONS[0].boards[0], { ...OPTIONS[0].boards[1], canWrite: true }] }]);
  same.wizardForm = () => ({});
  await same.refreshWizard(1);
  assert.deepEqual([same.wiz.step, same.wiz.confirmed, same.wiz.selected.size, sameRenders()], [2, true, 2, 0]);
});

test("a refusal while on Boards: removed boards are drawn again (no longer ticked); unchanged list after VALIDATION_ERROR is worded accurately", async () => {
  const p = wizard();
  refusedWith(p, [{ ...OPTIONS[0], boards: [OPTIONS[0].boards[0]] }]);
  p.wiz.step = 1;
  let drawn = 0; p.drawPicker = () => { drawn += 1; };
  await p.refreshAfterRefusal(1);
  assert.deepEqual([p.wiz.step, [...p.wiz.selected.keys()], drawn], [1, [EDIT], 1]);

  const same = wizard({ options: [{ ...OPTIONS[0], boards: [OPTIONS[0].boards[0], { ...OPTIONS[0].boards[1], canWrite: true }] }] });
  refusedWith(same, [{ ...OPTIONS[0], boards: [OPTIONS[0].boards[0], { ...OPTIONS[0].boards[1], canWrite: true }] }]);
  same.wiz.error = "Checking…";
  await same.refreshAfterRefusal(1, { unchanged: "still offers every board you chose" });
  assert.equal(same.wiz.error, "still offers every board you chose");
  assert.doesNotMatch(same.wiz.error, /has been refreshed/);
});

test("restricted writes: boards outside the list are marked with general wording, never 'Read only for you'", () => {
  const p = wizard({ restricted: true });
  const synced = boxFor(p.workspaceSectionHtml(OPTIONS[0], OPTIONS[0].boards, true), SYNCED);
  assert.match(synced, /\sdisabled/);
  assert.match(visibleText(synced), /API writes are limited to specific boards right now/);
  assert.doesNotMatch(visibleText(synced), /Read only for you/);
  assert.match(visibleText(p.pickerHtml()), /API writes are limited to specific boards right now/);
  assert.doesNotMatch(visibleText(p.pickerHtml()), /Read only for you/);
  assert.match(visibleText(wizard().pickerHtml()), /Read only for you/, "unrestricted wording unchanged");
});

test("the pruning notice names the removed boards (escaped)", () => {
  const p = wizard({ options: [{ ...OPTIONS[0], boards: [OPTIONS[0].boards[0], { id: SYNCED, name: "Sync <b>", archived: false, canWrite: false }] }] });
  p.wiz.selected.set(SYNCED, WS);
  p.pruneSelection();
  let html = "";
  const area = { setAttribute() {}, querySelectorAll: () => [], set innerHTML(v) { html = v; } };
  p.updateNav = () => {}; p.drawCounts = () => {};
  // drawPicker reads the area through document.querySelector: give the VM document that one element.
  p.testDocument.querySelector = (selector) => (selector === "#apikey-workspaces" ? area : null);
  p.drawPicker();
  assert.match(html, /removed from this write key's selection: “Sync &lt;b&gt;”/);
});

test("Connect an application: every example reads ALL records (the shared ApiTokenDocs.examples), none stops at the first page", () => {
  const origin = "https://jarc.example.invalid";
  const context = { window: { location: { origin } }, document: { querySelector: () => null, querySelectorAll: () => [] }, console, icon: () => "", CSS: { escape: (v) => v }, TextDecoder };
  vm.createContext(context);
  vm.runInContext(read("ApiTokenDocs.js"), context);
  vm.runInContext(read("ApiTokensPanel.js"), context);
  vm.runInContext("window.ApiTokensPanel = ApiTokensPanel;", context);
  vm.runInContext(read("ApiKeyWizard.js"), context);
  const P = context.window.ApiTokensPanel, p = Object.create(P.prototype);
  p.c = { view: { escape: (v) => String(v) } };
  const records = `${origin}/api/v1/external/boards/${EDIT}/records`;
  const text = (kind) => p.exampleHtml(kind, EDIT);
  const ex = context.window.ApiTokenDocs.examples(origin, EDIT);
  assert.ok(text("powerbi").includes(ex.m) && ex.m.includes(`${origin}/api/v1/external/boards/${EDIT}`) && ex.m.includes("records/export"));
  assert.ok(text("fetch").includes(`${records}/export`) && /end\?\.complete === true/.test(text("fetch")));
  assert.ok(text("curl").includes(`${records}/export`) && text("curl").includes("tail -n 1"));
  assert.match(text("automate"), /Count 5000[\s\S]*30,000 records[\s\S]*"retryPolicy"/);
  assert.match(text("n8n"), /nextCursor !== null \|\| last\.pagination\.hasMore === true/);
  assert.match(text("apps"), /JARC_CURSOR[\s\S]*COMPLETE/);
  assert.match(text("postman"), /ONE page[\s\S]*setNextRequest/);
  assert.ok(text("python").includes(`${records}/export`) && text("python").includes('end.get("complete") is True'));
  for (const kind of ["powerbi", "automate", "n8n", "apps", "fetch", "python", "postman", "curl"]) assert.doesNotMatch(text(kind), /More pages: while|For the next page add cursor/, kind);
  // P12 docs: the export examples that retrieve everything come first and are labelled Primary; the cURL one only detects an
  // incomplete export (Quick check, it doesn't continue); the paged ones are labelled Advanced.
  const html = p.connectionHtml({ name: "Synthetic", prefix: "jarc_x", scopes: ["read"], workspaces: [], boards: [] });
  const options = [...html.matchAll(/<option value="(\w+)">([^<]*)<\/option>/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(options.slice(0, 4).map(([id]) => id), ["fetch", "python", "powerbi", "curl"]);
  assert.ok(options.slice(0, 3).every(([, label]) => label.startsWith("Primary:")) && options.slice(4).every(([, label]) => label.startsWith("Advanced:")));
  assert.match(options[3][1], /^Quick check: .*doesn(&#39;|')?t continue/);
  assert.match(text("curl"), /QUICK CHECK: detects an incomplete export; it doesn't continue/);
  assert.match(text("automate"), /can't read Retry-After/);
  assert.match(html, /<strong>Primary:<\/strong> the <strong>export endpoint<\/strong>[\s\S]*<strong>Advanced:<\/strong> the <strong>records endpoint<\/strong>/);
  for (const kind of ["automate", "n8n", "apps", "postman"]) assert.match(text(kind), /ADVANCED/, kind);
});
