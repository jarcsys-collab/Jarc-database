// Browser side of Connect deletions (doc 25 §19.4 rows 4/8/13, §11; stream D). Prepared WITHOUT a browser: static checks of the
// shipped site/assets sources (cheap, no memory). The headless-browser versions (tests/support/headless-browser.js) are added by
// stream D with the UI itself; they run only when JARC_CONNECT_UI_TESTS=1 so nothing here ever launches a browser by default.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path");
const W = require("./support/connect-cleanup-world");

const asset = (name) => fs.readFileSync(path.join(W.SITE, name), "utf8");
const HEADLESS = process.env.JARC_CONNECT_UI_TESTS === "1";

describe("Connect deletion: browser texts and states (static)", () => {
  test("dropped links on save are reported (finding 3: ResourceApiAdapter.noteDropped toast)", () => {
    W.assertHas(asset("ResourceApiAdapter.js"), /noteDropped\(response\)/);
    W.assertHas(asset("AppController.js"), /onDroppedLinks = \(n\) =>.*to deleted records/);
  });

  test("review 32 M-1: links between records moved together get their own notice (movedTogetherLinks), never \"links to deleted records\"", async () => {
    W.assertHas(asset("ResourceApiAdapter.js"), /this\.noteMovedTogether\(response\)/);
    W.assertHas(asset("AppController.js"), /onMovedTogetherLinks = \(n\) =>.*between the moved records/);
    // The handler totals the counts and ignores droppedLinks (a different notice).
    const src = asset("ResourceApiAdapter.js"), body = src.slice(src.indexOf("noteMovedTogether(response) {"), src.indexOf("noteLinksRemoved(response) {"));
    const noteMovedTogether = new Function("response", body.slice(body.indexOf("{") + 1, body.lastIndexOf("}")));
    const seen = [], fake = { onMovedTogetherLinks: (n) => seen.push(n), onDroppedLinks: () => seen.push("dropped") };
    noteMovedTogether.call(fake, { movedTogetherLinks: { peer: 2, other: 1 } });
    noteMovedTogether.call(fake, { droppedLinks: { peer: 1 } });
    assert.deepEqual(seen, [3]);
  });

  test("delete confirm warns about inbound links that Undo can't restore (only when the board has inbound rows)", () => {
    W.assertHas(W.siteText(), /Links from other boards to (these records|this record) are removed; Undo can.t restore them/);
  });

  test("a Connect column whose target board was deleted shows `broken` (empty cells, no chips, settings explain why)", () => {
    const text = W.siteText();
    W.assertHas(text, /unavailableReasons\?*\.?\[?[^\n]*["']broken["']/, "the grid reads the broken reason from /related");
    W.assertHas(text, /linked board (was|has been) deleted/i);
  });

  test("a record move reports 'N links removed' — counted only for boards the mover can view (no count otherwise)", () => {
    const text = W.siteText();
    W.assertHas(text, /links? removed/);
    W.assertHas(asset("ResourceApiAdapter.js"), /linksRemoved/);
  });

  test("archived linked records render struck through and can't be picked; deleted ones never render a chip", () => {
    const text = W.siteText();
    W.assertHas(text, /link-chip--archived/, "struck-through archived chip");
    W.assertHas(text, /link-chip--restricted/, "restricted chip (no name, no ID)");
  });

  // The headless suite is tests/connect-ui.test.js (one browser, local test MongoDB): it runs on its own in the normal suite; here it
  // runs once more as a child process only on request, so this file never launches a browser by default.
  test("headless: confirm text, broken column after a board delete, move toast, no counts / IDs for invisible boards", { skip: HEADLESS ? false : "set JARC_CONNECT_UI_TESTS=1 (launches a headless browser; the same suite is tests/connect-ui.test.js)" }, () => {
    const run = require("child_process").spawnSync(process.execPath, ["--test", "--test-concurrency=1", path.join(__dirname, "connect-ui.test.js")], { encoding: "utf8", timeout: 600000, env: Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "NODE_TEST_CONTEXT")) }); // a plain run, not a child of this runner
    assert.equal(run.status, 0, (run.stdout || "").split("\n").filter((l) => /✖|fail \d/.test(l)).slice(0, 20).join("\n"));
    assert.match(run.stdout, /ℹ fail 0/);
    assert.doesNotMatch(run.stdout, /ℹ pass 0/, "the suite really ran (not skipped)");
  });
});
