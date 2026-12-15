// Automatic first group in the browser: a new record that nobody put in a group goes to the board's first ACTIVE
// (non-archived) group, the same rule the server uses for a form set to "The board's first active group" (groupId null,
// server/src/services/form-service.js). The unchanged browser files (StorageService.js, BoardModel.js, FormsPanel.js) run in
// an isolated vm context with local storage only: no server, no network. Synthetic data only.
//
// Expected on the baseline (production 8bb4217):
//   FAIL  "quickAdd with no group skips an archived first group"   (reproduction: the row landed in the archived groups[0])
//   FAIL  "quickAdd on a board whose groups are all archived sets no group" (baseline put it in the archived groups[0])
//   FAIL  "the form designer offers \"The board's first active group\"" (baseline label: "The board's first group")
//   PASS  (pins unchanged behaviour) explicit quickAdd group, a group column's defaultValue, upsert() of a new record.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path"), vm = require("vm");

const ASSETS = path.resolve(__dirname, "..", "..", "site", "assets");

// The same isolated browser context as migration.test.js (localStorage-backed model).
async function newModel() {
  const store = new Map();
  const storage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k), key: (i) => [...store.keys()][i] ?? null, get length() { return store.size; } };
  const window = { location: { search: "" }, localStorage: storage, sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} }, dispatchEvent() {}, addEventListener() {} };
  const context = vm.createContext({ window, console, URLSearchParams, crypto: globalThis.crypto, CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } }, setTimeout, clearTimeout, structuredClone });
  for (const file of ["StorageService.js", "BoardModel.js"]) vm.runInContext(fs.readFileSync(path.join(ASSETS, file), "utf8"), context, { filename: file });
  const model = new window.BoardModel(window.jarcStorage);
  await model.init();
  model.createBoard("ZZ Synthetic board", "", "inventory"); // has a group column; groups New / Working / Done
  return model;
}
const rowOf = (model, id) => model.rows.find((r) => r.id === id);
const archiveAll = (model) => model.board.groups.forEach((g) => model.setGroupMeta(g, { archived: true }));

describe("automatic first group: new records skip archived groups (BoardModel)", () => {
  test("quickAdd with no group skips an archived first group (reproduction)", async () => {
    const model = await newModel();
    assert.deepEqual([...model.board.groups], ["New", "Working", "Done"]);
    assert.equal(model.archiveGroup("New"), true, "the first group is archived");
    assert.deepEqual([...model.activeGroups], ["Working", "Done"]);
    const row = rowOf(model, model.quickAdd());
    assert.equal(model.groupOf(row), "Working", `the new row must be in the first active group "Working"; got ${JSON.stringify(model.groupOf(row))}`);
    await model.whenSaved();
  });

  test("quickAdd with an explicit group keeps it, even when that group is archived", async () => {
    const model = await newModel();
    assert.equal(model.archiveGroup("Working"), true);
    const row = rowOf(model, model.quickAdd("Working"));
    assert.equal(model.groupOf(row), "Working", "an explicit choice is never replaced");
    await model.whenSaved();
  });

  test("a group column's explicit defaultValue is kept", async () => {
    const model = await newModel();
    model.groupColumn.defaultValue = "Done";
    assert.equal(model.archiveGroup("New"), true);
    assert.equal(model.archiveGroup("Done"), true);
    const row = rowOf(model, model.quickAdd());
    assert.equal(model.groupOf(row), "Done", "the configured default wins over the automatic first active group");
    await model.whenSaved();
  });

  test("quickAdd on a board whose groups are all archived sets no group", async () => {
    const model = await newModel();
    archiveAll(model);
    assert.deepEqual([...model.activeGroups], []);
    const row = rowOf(model, model.quickAdd());
    assert.equal(model.groupOf(row), "", `no active group: the record has no group (as with forms); got ${JSON.stringify(model.groupOf(row))}`);
    await model.whenSaved();
  });

  test("upsert() of a new record without a group joins the first active group (unchanged)", async () => {
    const model = await newModel();
    assert.equal(model.archiveGroup("New"), true);
    const created = model.upsert({ serial: "ZZ synthetic item" });
    assert.equal(model.groupOf(rowOf(model, created.id) || created), "Working");
    await model.whenSaved();
  });
});

describe("form designer label (FormsPanel)", () => {
  test("the form designer offers \"The board's first active group\" with value \"\"", () => {
    let html = "";
    const esc = (v) => String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    const window = { addEventListener() {} };
    const context = vm.createContext({ window, console, icon: () => "" });
    vm.runInContext(`${fs.readFileSync(path.join(ASSETS, "FormsPanel.js"), "utf8")}\n;globalThis.FormsPanel = FormsPanel;`, context, { filename: "FormsPanel.js" });
    const board = { id: "zz-board", name: "ZZ Synthetic board", columns: [{ key: "serial", label: "Item", type: "text" }, { key: "group", label: "Group", type: "group" }] };
    const adapter = { boards: new Map([["zz-board", { groups: [{ id: "zz-g1", name: "ZZ Alpha" }, { id: "zz-g2", name: "ZZ Beta" }] }]]) };
    const controller = { model: { board, workspace: { role: "admin" }, storage: { adapter } }, view: { escape: esc, attr: esc, closeButton: () => "", overlay: (h) => { html = h; } } };
    const panel = new context.FormsPanel(controller);
    panel.design({ name: "ZZ form", description: "", mode: "create", groupId: null, fields: [], status: "draft" });
    const select = html.match(/<select name="groupId">([\s\S]*?)<\/select>/);
    assert.ok(select, "the designer has the \"Add new records to\" select");
    const options = [...select[1].matchAll(/<option value="([^"]*)"[^>]*>([^<]*)<\/option>/g)].map((m) => ({ value: m[1], text: m[2] }));
    assert.deepEqual(options[0], { value: "", text: "The board's first active group" }, `first option; got ${JSON.stringify(options[0])}`);
    assert.ok(!options.some((o) => o.text === "The board's first group"), "the old label is gone");
    assert.deepEqual(options.slice(1).map((o) => o.value), ["zz-g1", "zz-g2"], "the board's groups follow, unchanged");
  });
});
