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

// Review EM 54 I-2: on Windows the npm Railway CLI is a railway.cmd shim, which Node >= 18.20.2 refuses to start without a shell
// (EINVAL), so the preflight always answered UNKNOWN. These tests never call the real Railway CLI: a fake railway.cmd is written to
// a temporary folder that is the only thing on PATH (besides System32), or the process runner is injected.
describe("release preflight: running the Railway CLI (EM 54 I-2)", () => {
  const fs = require("fs");
  const os = require("os");
  const { defaultRailway, parseArgs } = require("../scripts/release-preflight");
  const ARGS = ["variables", "--service", "jarc-database", "--environment", "production", "--json"];

  test("Windows: a railway.cmd shim on PATH is run through cmd.exe with exactly the fixed arguments", { skip: process.platform !== "win32" && "Windows only" }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarc-preflight-"));
    fs.writeFileSync(path.join(dir, "railway.cmd"), `@echo off\r\necho %*> "%~dp0args.txt"\r\necho {"${VARIABLE}":"${SECRET_LIST}"}\r\n`);
    const sys = path.join(process.env.SystemRoot || "C:\\Windows", "System32");
    const env = { ...process.env, PATH: `${dir};${sys}`, Path: `${dir};${sys}` };
    assert.equal(productionListed({ exec: (args) => defaultRailway(args, { env }) }), true);
    assert.equal(fs.readFileSync(path.join(dir, "args.txt"), "utf8").trim(), ARGS.join(" "));
    // A shim that fails (not logged in): unknown, never "nothing listed".
    fs.writeFileSync(path.join(dir, "railway.cmd"), "@echo off\r\necho not logged in 1>&2\r\nexit /b 1\r\n");
    assert.equal(productionListed({ exec: (args) => defaultRailway(args, { env }) }), null);
    // No railway at all on PATH: unknown.
    fs.unlinkSync(path.join(dir, "railway.cmd"));
    assert.equal(productionListed({ exec: (args) => defaultRailway(args, { env }) }), null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("Windows: railway.exe first; ENOENT or EINVAL fall back to cmd.exe /d /s /c; any other failure stops (fail closed)", () => {
    const calls = [];
    const runner = (exeError) => (file, args, options) => { calls.push({ file, args, verbatim: Boolean(options.windowsVerbatimArguments), shell: options.shell }); if (file === "railway.exe") throw Object.assign(new Error("x"), exeError); return "{}"; };
    for (const code of ["ENOENT", "EINVAL"]) {
      calls.length = 0;
      assert.equal(defaultRailway(ARGS, { platform: "win32", env: { SystemRoot: "C:\\Windows" }, run: runner({ code }) }), "{}");
      assert.deepEqual(calls.map((c) => c.file), ["railway.exe", "C:\\Windows\\System32\\cmd.exe"]);
      assert.deepEqual(calls[1].args, ["/d", "/s", "/c", `"railway ${ARGS.join(" ")}"`]);
      assert.equal(calls[1].verbatim, true);
      assert.equal(calls[1].shell, false);
    }
    calls.length = 0;
    assert.throws(() => defaultRailway(ARGS, { platform: "win32", env: {}, run: runner({ status: 1 }) }));
    assert.deepEqual(calls.map((c) => c.file), ["railway.exe"], "a railway.exe that ran and failed is not retried");
    calls.length = 0;
    defaultRailway(ARGS, { platform: "linux", env: {}, run: (file, args) => { calls.push({ file, args }); return "{}"; } });
    assert.deepEqual(calls, [{ file: "railway", args: ARGS }]);
  });

  test("arguments cmd.exe could interpret are refused before any process starts", () => {
    const never = () => { throw new Error("must not run"); };
    for (const bad of ["jarc&calc", "a b", "x|y", "%PATH%", "a\"b", "a^b", "!x!", "a>b", ""]) {
      assert.throws(() => defaultRailway(["variables", "--service", bad], { platform: "win32", env: {}, run: never }), /Unsafe Railway CLI argument/);
    }
    assert.throws(() => parseArgs(["--commit", "HEAD", "--service", "jarc&calc"]), /--service/);
    assert.throws(() => parseArgs(["--commit", "HEAD", "--environment=prod uction"]), /--environment/);
    assert.equal(run(["--commit", "HEAD", "--service=x&y"], { git, exec: never, log: () => {} }), 2);
  });
});
