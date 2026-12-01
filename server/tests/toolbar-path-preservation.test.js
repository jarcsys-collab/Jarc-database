// Owner decision (release prep): saved views keep PRODUCTION's results on each path. For views as production stores them, this
// release must show the same records as the ACTUAL older code (default 197f2d9 and ffd2887; JARC_PATH_REFS):
//   browser path (a complete board): the older BoardModel.js (read from git) vs this release's, on the same rows;
//   server path (a large board): the conditions each release's page sends (serverQuery), turned into a MongoDB query by THAT
//   release's own server code (domain/record-filter.js), run on the same documents.
// Rows cover whitespace (around and only), plain-name People values beside user references, and blanks ("", null, missing,
// whitespace-only, empty lists). The one documented server-path difference (T2: Blank also matches an empty list) is asserted
// as such. No browser, no network; synthetic values only.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path"), vm = require("vm");
const { execFileSync } = require("child_process");
const { ObjectId } = require("mongodb");
const { FakeMongoClient } = require("./support/fake-mongo");
const { loadBrowser, memoryStorage } = require("./support/browser-model");
const NEW_FILTER = require("../src/domain/record-filter");

const REFS = (process.env.JARC_PATH_REFS || "197f2d9,ffd2887").split(",").map((s) => s.trim()).filter(Boolean);
const REPO = path.resolve(__dirname, "..", "..");
const plain = (v) => JSON.parse(JSON.stringify(v));

// The older release's files (site/assets and server/src), read from git into node_modules/.cache once.
function olderTree(ref) {
  const dir = path.join(REPO, "server", "node_modules", ".cache", `jarc-path-${ref.replace(/[^0-9A-Za-z_-]/g, "")}`);
  if (fs.existsSync(path.join(dir, ".complete"))) return dir;
  const git = (args, input) => execFileSync("git", args, { cwd: REPO, input, maxBuffer: 256 * 1024 * 1024 });
  const listing = git(["ls-tree", "-r", ref, "--", "site/assets", "server/src"]).toString("utf8").split("\n").filter(Boolean)
    .map((line) => { const [meta, file] = line.split("\t"); const [, type, sha] = meta.split(" "); return { type, sha, file }; }).filter((e) => e.type === "blob");
  const out = git(["cat-file", "--batch"], listing.map((e) => e.sha).join("\n") + "\n");
  let at = 0;
  for (const entry of listing) {
    const eol = out.indexOf(10, at), size = Number(out.subarray(at, eol).toString("utf8").split(" ")[2]);
    const target = path.join(dir, ...entry.file.split("/"));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, out.subarray(eol + 1, eol + 1 + size));
    at = eol + 1 + size + 1;
  }
  fs.writeFileSync(path.join(dir, ".complete"), ref);
  return dir;
}
// The older browser model, as loadBrowser does for this release (same globals), from the older files.
function olderBrowser(dir) {
  const window = { location: { search: "" }, localStorage: memoryStorage(), sessionStorage: memoryStorage(), dispatchEvent() {}, addEventListener() {} };
  const context = vm.createContext({ window, console, URLSearchParams, AbortController, setTimeout, clearTimeout, structuredClone, crypto: globalThis.crypto, CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } } });
  for (const file of ["ResourceApiAdapter.js", "StorageService.js", "FilterValues.js", "BoardModel.js"]) {
    const p = path.join(dir, "site", "assets", file);
    if (fs.existsSync(p)) vm.runInContext(fs.readFileSync(p, "utf8"), context, { filename: `${file} (older)` });
  }
  return window;
}

const ME = "user:aaaaaaaaaaaaaaaaaaaaaaaa", ANA = "user:bbbbbbbbbbbbbbbbbbbbbbbb";
const PROFILE = { name: "Tara Tester", initials: "TT", email: "tara@example.invalid" };
const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "status", label: "Status", type: "status", options: ["Open", "Done"] }, { key: "owner", label: "Owner", type: "owner" }, { key: "notes", label: "Notes", type: "text" }, { key: "dueDate", label: "Due", type: "date" }];
const NOTES = ["north yard", " north yard", "north yard ", "North Yard", "south yard", "", null, undefined, "   ", "north", "yard north "];
const OWNERS = [[ME], [ANA], ["Tara Tester"], ["TT"], ["tara@example.invalid"], [ME, "Tara Tester"], [], "", null, "Tara Tester", ["  "]];
const ROWS = NOTES.flatMap((notes, i) => OWNERS.map((owner, j) => ({ id: `r${i}-${j}`, serial: `R${i}-${j}`, status: ["Open", "Done", "", " Done"][(i + j) % 4], notes, owner })));

// Views as production stores them (legacy settings, and `filter` conditions saved through Advanced filters).
const CF = (o) => JSON.stringify(o);
const VIEWS = [
  ["column filter equals (spaces around the value)", { columnFilter: CF({ key: "notes", op: "equals", value: " north yard " }) }],
  ["column filter equals", { columnFilter: CF({ key: "notes", op: "equals", value: "north yard" }) }],
  ["column filter contains, trailing space", { columnFilter: CF({ key: "notes", op: "contains", value: "yard " }) }],
  ["column filter contains", { columnFilter: CF({ key: "notes", op: "contains", value: "north" }) }],
  ["column filter is (text)", { columnFilter: CF({ key: "notes", op: "in", value: ["north yard"] }) }],
  ["column filter empty", { columnFilter: CF({ key: "notes", op: "empty", value: "" }) }],
  ["column filter not empty", { columnFilter: CF({ key: "notes", op: "not-empty", value: "" }) }],
  ["My records (plain names too)", { quickFilter: "mine" }],
  ["Person = a user", { personFilter: ME }],
  ["Person = a plain name", { personFilter: "Tara Tester" }],
  ["Status", { status: "Done" }],
  ["saved filter: not equals", { filter: { op: "and", rules: [{ key: "notes", cmp: "notEqualsText", values: ["north yard"] }] } }],
  ["saved filter: equals with spaces", { filter: { op: "and", rules: [{ key: "notes", cmp: "equalsText", values: [" north yard"] }] } }],
  ["saved filter: contains", { filter: { op: "and", rules: [{ key: "notes", cmp: "contains", values: ["yard "] }] } }],
  ["saved filter: is empty", { filter: { op: "and", rules: [{ key: "owner", cmp: "empty" }] } }],
  ["saved filter: Blank (in \"\") on People", { filter: { op: "and", rules: [{ key: "owner", cmp: "in", values: [""] }] } }],
  ["saved filter: Blank (in \"\") on text", { filter: { op: "and", rules: [{ key: "notes", cmp: "in", values: [""] }] } }],
  ["saved filter: not Blank on People", { filter: { op: "and", rules: [{ key: "owner", cmp: "notIn", values: [""] }] } }],
  ["saved filter: person is a plain name", { filter: { op: "and", rules: [{ key: "owner", cmp: "in", values: ["Tara Tester"] }] } }]
];
// The one server-path difference this release makes on purpose (T2, documented in doc 11, audited by check 3).
const T2_BLANK = new Set(["saved filter: Blank (in \"\") on People", "saved filter: not Blank on People"]);

async function model(window) {
  const m = new window.BoardModel(new window.StorageService(new window.LocalAsyncAdapter()));
  await m.init();
  m.screen = "board"; m.currentBoardId = m.workspace.boards[0].id; m.me = ME; m.profile = { ...m.profile, ...PROFILE };
  m.board.columns = plain(COLUMNS);
  m.board.records = plain(ROWS.map((r) => Object.fromEntries(Object.entries(r).filter(([, v]) => v !== undefined))));
  return m;
}

describe("saved views keep production's results on each path (older code vs this release)", () => {
  for (const ref of REFS) {
    describe(`against ${ref}`, () => {
      const dir = olderTree(ref), OLD_FILTER = require(path.join(dir, "server", "src", "domain", "record-filter"));
      const fake = new FakeMongoClient(), boardId = new ObjectId(), board = { _id: boardId, columns: plain(COLUMNS) };
      const docs = ROWS.map((r) => ({ _id: new ObjectId(), boardId, archived: false, serial: r.serial, values: Object.fromEntries(Object.entries(r).filter(([k, v]) => k !== "id" && v !== undefined)) }));
      const ready = fake.db("p").collection("records").insertMany(docs);
      // The records a page's query gives on the server, through that release's own server code.
      const serverRows = async (F, q, opts) => {
        await ready;
        const ctx = { me: ME, today: F.dayIn ? F.dayIn() : new Date().toISOString().slice(0, 10) };
        const parts = [q.filter, q.also].filter(Boolean).map((f) => F.filterQuery(F.filterForBoard(f, board, opts), board, ctx));
        const found = await fake.db("p").collection("records").find({ boardId, ...(parts.length ? { $and: parts } : {}) }).toArray();
        return found.map((d) => d.values.serial).sort();
      };
      for (const [name, settings] of VIEWS) {
        test(name, async () => {
          const older = await model(olderBrowser(dir)), now = await model(loadBrowser({ extra: [] }).window);
          for (const m of [older, now]) { m.board.savedViews = [{ id: 1, name: "V", view: "table", ...plain(settings) }]; m.applyView(1); }
          // Browser path (a complete board): the same records as production showed.
          const a = plain(older.visibleRows.map((r) => r.serial).sort()), b = plain(now.visibleRows.map((r) => r.serial).sort());
          assert.deepEqual(b, a, `${name}: complete board (browser)`);
          // Server path (a large board): what each page sends, as that release's server answers it.
          const oldRows = await serverRows(OLD_FILTER, older.serverQuery(), undefined), newRows = await serverRows(NEW_FILTER, now.serverQuery(), { valueMax: NEW_FILTER.QUERY_VALUE_MAX });
          if (T2_BLANK.has(name)) {
            // T2: Blank on People now also matches an empty list ([]): documented change, audited before release (doc 13 check 3).
            const emptyLists = ROWS.filter((r) => Array.isArray(r.owner) && r.owner.length === 0).map((r) => r.serial).sort();
            const expected = name.includes("not Blank") ? oldRows.filter((s) => !emptyLists.includes(s)) : [...new Set([...oldRows, ...emptyLists])].sort();
            assert.deepEqual(newRows, expected, `${name}: large board differs only by the empty lists (T2)`);
          } else assert.deepEqual(newRows, oldRows, `${name}: large board (server)`);
          // Nothing in the saved view is rewritten by opening it.
          assert.deepEqual(plain(now.board.savedViews[0]), { id: 1, name: "V", view: "table", ...plain(settings) });
        });
      }
    });
  }
});
