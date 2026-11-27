// Release preflight prototype (scripts/release-preflight.js, EM plan 53 §12): refuses to deploy a build below the members-only
// boundary while production lists members-only workspaces. No Railway call and no network here: the Railway CLI is injected.
// The git checks read this repository's own history (HEAD = this branch, 197f2d9 = R6 production, below the boundary).
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("child_process");
const path = require("path");
const { run, decide, commitGeneration, productionListed, deployUpdates, VARIABLE } = require("../scripts/release-preflight");

const repo = path.join(__dirname, "..", "..");
const git = (args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
const SECRET_LIST = "0123456789abcdef01234567,fedcba9876543210fedcba98";
const railwayWith = (vars) => () => JSON.stringify(vars);
const R6 = "197f2d9";

describe("release preflight (members-only rollback boundary)", () => {
  test("decision table", () => {
    assert.equal(decide({ listed: false, generation: 0 }).ok, true);
    assert.equal(decide({ listed: false, generation: 1 }).ok, true);
    assert.deepEqual([decide({ listed: true, generation: 0 }).ok, decide({ listed: true, generation: 0 }).code], [false, "BELOW_BOUNDARY"]);
    assert.equal(decide({ listed: true, generation: 1 }).ok, true);
    assert.equal(decide({ listed: true, generation: 1, boundary: 2 }).ok, false, "a raised boundary refuses MO1");
    assert.deepEqual([decide({ listed: null, generation: 1 }).ok, decide({ listed: null, generation: 1 }).code], [false, "UNKNOWN_PRODUCTION_STATE"], "fail closed");
  });

  test("the commit's generation comes from its files: this branch is MO1, R6 production (197f2d9) has none", () => {
    assert.equal(commitGeneration("HEAD", { git }), 1);
    assert.equal(commitGeneration(R6, { git }), 0);
    assert.equal(commitGeneration("0000000000000000000000000000000000000001", { git }), 0, "unknown commit: no enforcement");
    assert.throws(() => commitGeneration("--output=x", { git }), /Not a commit/);
  });

  test("production state: presence only; the value is never returned or printed", () => {
    assert.equal(productionListed({ exec: railwayWith({ [VARIABLE]: SECRET_LIST }) }), true);
    assert.equal(productionListed({ exec: railwayWith({ [VARIABLE]: "  " }) }), false);
    assert.equal(productionListed({ exec: railwayWith({ OTHER: "x" }) }), false);
    assert.equal(productionListed({ exec: () => { throw Object.assign(new Error("nope"), { code: "ENOENT" }); } }), null);
    assert.equal(productionListed({ exec: () => "not json" }), null);
    const lines = [];
    const code = run(["--commit", R6], { git, exec: railwayWith({ [VARIABLE]: SECRET_LIST }), log: (l) => lines.push(l) });
    assert.equal(code, 1);
    assert.match(lines.join("\n"), /BELOW_BOUNDARY/);
    assert.equal(lines.join("\n").includes("0123456789abcdef01234567"), false, "no workspace id in the output");
  });

  test("run: refuses an old build while listed, allows it while nothing is listed, allows MO1; unknown state refuses", () => {
    const quiet = { git, log: () => {} };
    assert.equal(run(["--commit", R6], { ...quiet, exec: railwayWith({ [VARIABLE]: SECRET_LIST }) }), 1);
    assert.equal(run(["--commit", R6], { ...quiet, exec: railwayWith({}) }), 0);
    assert.equal(run(["--commit", "HEAD"], { ...quiet, exec: railwayWith({ [VARIABLE]: SECRET_LIST }) }), 0);
    assert.equal(run(["--commit", R6], { ...quiet, exec: () => { throw new Error("not logged in"); } }), 2);
    assert.equal(run(["--commit", R6, "--listed=no"], { ...quiet, exec: () => { throw new Error("must not be called"); } }), 0);
    assert.equal(run(["--commit", R6, "--listed=yes"], quiet), 1);
    assert.equal(run(["--commit", "HEAD", "--boundary", "MO2", "--listed=yes"], quiet), 1);
    assert.equal(run(["--bogus"], quiet), 2);
  });

  test("pre-push: only updates of the deploy branch are checked; deletions and other branches pass", () => {
    const head = git(["rev-parse", "HEAD"]).trim(), old = git(["rev-parse", R6]).trim(), zero = "0".repeat(40);
    const stdin = [`refs/heads/x ${old} refs/heads/feature ${zero}`, `refs/heads/y ${zero} refs/heads/backend-stage-12-entra ${old}`, `refs/heads/z ${old} refs/heads/backend-stage-12-entra ${head}`].join("\n");
    assert.deepEqual(deployUpdates(stdin), [old]);
    const listed = railwayWith({ [VARIABLE]: SECRET_LIST });
    assert.equal(run(["--pre-push", "origin", "https://example.invalid/repo.git"], { git, exec: listed, stdin, log: () => {} }), 1, "old build to the deploy branch: refused");
    assert.equal(run(["--pre-push", "origin"], { git, exec: listed, stdin: `refs/heads/z ${head} refs/heads/backend-stage-12-entra ${old}`, log: () => {} }), 0);
    assert.equal(run(["--pre-push", "origin"], { git, exec: () => { throw new Error("not called"); }, stdin: `refs/heads/x ${old} refs/heads/feature ${zero}`, log: () => {} }), 0, "no deploy-branch update: no Railway call");
  });
});
