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
// Owner decision C: while listed, a deploy needs a recorded boundaryCommit. Tests of the listed + capable path record ffd2887 (an
// ancestor of this branch) as the boundary, without the committed denylist (synthetic boundary file).
const RECORDED = { readBoundary: () => JSON.stringify({ boundary: "MO1", boundaryCommit: git(["rev-parse", "ffd2887"]).trim() }) };
// MO1 8482f90 is deployed and recorded in the committed release-boundary.json. UNRECORDED: the committed file (denylist included)
// with boundaryCommit null, so the pre-recording paths (BOUNDARY_NOT_RECORDED) stay tested.
const MO1_DEPLOYED = "8482f901410da5244201d45d2ec22c743b4c75da";
const COMMITTED_FILE = require("fs").readFileSync(path.join(__dirname, "..", "scripts", "release-boundary.json"), "utf8");
const UNRECORDED = { readBoundary: () => JSON.stringify({ ...JSON.parse(COMMITTED_FILE), boundaryCommit: null }) };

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
    assert.equal(run(["--commit", "HEAD"], { ...quiet, ...RECORDED, exec: railwayWith({ [VARIABLE]: SECRET_LIST }) }), 0);
    assert.equal(run(["--commit", "HEAD"], { ...quiet, ...UNRECORDED, exec: railwayWith({ [VARIABLE]: SECRET_LIST }) }), 1, "decision C: listed while boundaryCommit is unrecorded");
    assert.equal(run(["--commit", "HEAD"], { ...quiet, exec: railwayWith({ [VARIABLE]: SECRET_LIST }) }), 0, "committed file: HEAD contains the recorded MO1 commit");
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
    assert.equal(run(["--pre-push", "origin"], { git, exec: listed, ...RECORDED, stdin: `refs/heads/z ${head} refs/heads/backend-stage-12-entra ${old}`, log: () => {} }), 0);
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

// Review EM 54 M-1: the commit check reads code, not text. A fake git serves this branch's own files with one change each.
describe("release preflight: the commit check ignores comments and strings; committed boundary (EM 54 M-1)", () => {
  const { stripComments, loadBoundary } = require("../scripts/release-preflight");
  const FILES = { access: "server/src/auth/access.js", check: "server/src/auth/members-only-check.js", server: "server/src/server.js" };
  const real = Object.fromEntries(Object.entries(FILES).map(([k, f]) => [k, git(["show", `HEAD:${f}`])]));
  const fakeGit = (change = {}, { ancestor = true } = {}) => (args) => {
    if (args[0] === "merge-base") { if (!ancestor) throw Object.assign(new Error("not an ancestor"), { status: 1 }); return ""; }
    const file = args[1].split(":").slice(1).join(":"), key = Object.keys(FILES).find((k) => FILES[k] === file);
    if (!key) throw new Error("no such file");
    return change[key] ? change[key](real[key]) : real[key];
  };
  const CALL = "await assertMembersOnlyEnforced(app, config);";
  const gen = (change, opts) => commitGeneration("HEAD", { git: fakeGit(change, opts), ...(opts?.boundaryCommit ? { boundaryCommit: opts.boundaryCommit } : {}) });

  test("this branch's real files pass the comment-aware check", () => {
    assert.ok(real.server.includes(CALL));
    assert.equal(gen({}), 1);
  });

  test("a commented-out or quoted start-up call is not enforcement", () => {
    assert.equal(gen({ server: (s) => s.replace(CALL, `// ${CALL}`) }), 0, "line comment");
    assert.equal(gen({ server: (s) => s.replace(CALL, `/* ${CALL} */`) }), 0, "block comment");
    assert.equal(gen({ server: (s) => s.replace(CALL, `const note = "${CALL.replace(/"/g, "")}";`) }), 0, "inside a string");
    assert.equal(gen({ server: (s) => s.replace(CALL, `const later = \`${CALL}\`;`) }), 0, "inside a template");
    assert.equal(gen({ server: (s) => s.replace(/const \{ assertMembersOnlyEnforced \} = require\("\.\/auth\/members-only-check"\);/, "// (import removed)") }), 0, "not imported");
  });

  test("the release marker must be declared in code and exported; the self-check must be defined and exported", () => {
    assert.equal(gen({ access: (s) => s.replace('const MEMBERS_ONLY_ENFORCEMENT = "MO1";', '// const MEMBERS_ONLY_ENFORCEMENT = "MO1";') }), 0, "marker commented out");
    assert.equal(gen({ access: (s) => s.replace(", MEMBERS_ONLY_ENFORCEMENT };", " };") }), 0, "marker not exported");
    assert.equal(gen({ check: (s) => s.replace("module.exports = { membersOnlySelfCheck, assertMembersOnlyEnforced };", "module.exports = { membersOnlySelfCheck };") }), 0, "start-up assertion not exported");
    assert.equal(gen({ check: (s) => s.replace(/async function assertMembersOnlyEnforced\(/, "/* async function assertMembersOnlyEnforced( */ async function unused(") }), 0, "assertion definition commented out");
  });

  // Review 54 I-2 / owner decision 6: the mandatory floor applies only while production lists something; the STRICTER rule
  // (partial members-only builds and the denylist) applies whatever production lists, even nothing or unknown.
  // Review 55 R-5: every undeployed MO1 candidate (pre-rebase on 197f2d9 and rebased on ffd2887 up to f69fdbc) is denied; a capable
  // commit outside the recorded boundary's history gets its own code.
  test("R-5: undeployed MO1 candidates are denied; a capable non-descendant of boundaryCommit is NOT_DESCENDANT_OF_BOUNDARY", () => {
    const lines = [];
    const at = (commit, extra = {}) => { lines.length = 0; return run(["--commit", commit, "--listed=yes"], { git, log: (l) => lines.push(l), ...extra }); };
    for (const c of ["00bbdbd", "baa55ba", "2308096", "f69fdbc"]) { assert.equal(at(c), 1, c); assert.match(lines.join(" "), /DENIED_COMMIT/, c); }
    // MO1 rebased onto bcffd41 (T1-T3): the intermediate commits, including the cherry-picked 8bbffa8 (020fef9) without the facets
    // cache scope, are denied too.
    for (const c of ["6aac437", "92802c3", "020fef9", "50bd932", "8bbffa8", "4595334", "6cd8047", "98a4bc1", "e6eeb8e"]) { assert.equal(at(c), 1, c); assert.match(lines.join(" "), /DENIED_COMMIT/, c); }
    assert.equal(at("HEAD", UNRECORDED), 1, "decision C: listed and boundaryCommit unrecorded");
    assert.match(lines.join(" "), /BOUNDARY_NOT_RECORDED/, "the new head is not denied, only unrecorded");
    // The committed file (boundaryCommit = deployed MO1 8482f90): MO1 and its descendants pass, production before it is below the
    // boundary, and a capable commit outside its history (not denylisted) is NOT_DESCENDANT_OF_BOUNDARY.
    assert.equal(at(MO1_DEPLOYED), 0); assert.match(lines.join(" "), /AT_OR_ABOVE_BOUNDARY/);
    assert.equal(at("HEAD"), 0); assert.match(lines.join(" "), /AT_OR_ABOVE_BOUNDARY/);
    assert.equal(at("6f2b232"), 1); assert.match(lines.join(" "), /BELOW_BOUNDARY/);
    const recordedNoDeny = { readBoundary: () => JSON.stringify({ boundary: "MO1", boundaryCommit: MO1_DEPLOYED }) };
    assert.equal(at("9cd0299", recordedNoDeny), 1, "capable MO1 build on bcffd41, not a descendant of 8482f90"); assert.match(lines.join(" "), /NOT_DESCENDANT_OF_BOUNDARY/);
    assert.equal(at("9cd0299"), 1); assert.match(lines.join(" "), /DENIED_COMMIT/, "with the committed denylist it is denied first");
    const full = (c) => git(["rev-parse", c]).trim();
    const boundaryAt = (c) => ({ readBoundary: () => JSON.stringify({ boundary: "MO1", boundaryCommit: full(c) }) });
    assert.equal(at("HEAD", boundaryAt("2308096")), 1);
    assert.match(lines.join(" "), /NOT_DESCENDANT_OF_BOUNDARY/);
    assert.doesNotMatch(lines.join(" "), /PARTIAL_MEMBERS_ONLY|lacks the workspace metadata privacy/);
    assert.equal(at("HEAD", boundaryAt("ffd2887")), 0, "a descendant of the recorded boundary passes");
    assert.equal(at("HEAD", boundaryAt("HEAD")), 0);
  });

  test("partial MO1 and denied commits are refused whatever production lists; 197f2d9 only while something is listed", () => {
    const lines = [];
    const at = (listed, commit, exec) => { lines.length = 0; return run(["--commit", commit, ...(listed ? [`--listed=${listed}`] : [])], { git, log: (l) => lines.push(l), ...(exec ? { exec } : {}) }); };
    const failing = () => { throw new Error("no railway"); };
    assert.equal(at("no", "a58c429"), 1); assert.match(lines.join(" "), /DENIED_COMMIT/);
    assert.equal(at("yes", "a58c429"), 1); assert.match(lines.join(" "), /DENIED_COMMIT/);
    assert.equal(at(null, "a58c429", failing), 1, "unknown production state: still refused, exit 1");
    assert.equal(at("no", R6), 0); assert.match(lines.join(" "), /NOTHING_LISTED/);
    assert.equal(at("yes", R6), 1); assert.match(lines.join(" "), /BELOW_BOUNDARY.*has no members-only enforcement/);
    assert.equal(at("no", "HEAD"), 0);
    assert.equal(at("yes", "HEAD"), 0, "listed: HEAD contains the recorded boundary");
    lines.length = 0;
    assert.equal(run(["--commit", "HEAD", "--listed=yes"], { git, log: (l) => lines.push(l), ...UNRECORDED }), 1, "decision C: listed, boundaryCommit unrecorded");
    assert.match(lines.join(" "), /BOUNDARY_NOT_RECORDED/);
    // Without the denylist, the capability rule alone refuses a58c429 (and any other partial build) whatever is listed.
    const noDeny = { readBoundary: () => '{"boundary":"MO1","boundaryCommit":null}' };
    lines.length = 0;
    assert.equal(run(["--commit", "a58c429", "--listed=no"], { git, log: (l) => lines.push(l), ...noDeny }), 1);
    assert.match(lines.join(" "), /PARTIAL_MEMBERS_ONLY/);
    assert.doesNotMatch(lines.join(" "), /has no members-only enforcement/, "the message no longer misdescribes a58c429");
    const partial = (args) => (args[0] === "show" && args[1].endsWith("server/src/auth/access.js") ? git(args).replace("async hiddenWorkspaceIds(", "async unusedHidden(") : git(args));
    assert.equal(run(["--commit", "HEAD", "--listed=no"], { git: partial, log: () => {}, ...noDeny }), 1, "a build without the filter is partial");
  });

  test("MO1 includes workspace metadata privacy: without the central filter or its self-check the build is below the boundary", () => {
    assert.equal(gen({ access: (s) => s.replace("async hiddenWorkspaceIds(", "async unusedHidden(") }), 0, "no central filter");
    assert.equal(gen({ check: (s) => s.split('"METADATA_OPEN"').join('/* "METADATA_OPEN" */ "X"') }), 0, "self-check 4 removed");
    assert.equal(gen({ check: (s) => s.split('"METADATA_MEMBER_HIDDEN"').join("'unused'") }), 0, "self-check 4 incomplete");
    // The undeployed a58c429 (members-only without metadata privacy) must never pass as MO1.
    assert.equal(commitGeneration("a58c429", { git }), 0);
  });

  test("stripComments keeps code, strings and regular expressions, and blanks only what it should", () => {
    const src = String.raw`const a = "x // y"; // gone` + "\n" + String.raw`const r = /\/\*[/]*/g; /* gone */ const b = ` + "`t`;";
    const out = stripComments(src);
    assert.equal(out.includes("gone"), false);
    assert.ok(out.includes('"x // y"') && out.includes(String.raw`/\/\*[/]*/g`) && out.includes("`t`"));
    assert.equal(stripComments(src, { blankStrings: true }).includes("x // y"), false);
    assert.equal(out.length, src.length, "positions are kept");
  });

  test("boundary commit (release-boundary.json): once recorded, the commit must contain it", () => {
    assert.equal(gen({}, { boundaryCommit: "1234567", ancestor: true }), 1);
    assert.equal(gen({}, { boundaryCommit: "1234567", ancestor: false }), 0);
    assert.throws(() => commitGeneration("HEAD", { git, boundaryCommit: "HEAD~1" }), /commit hash/);
    // Real history: an earlier MO commit of this branch is an ancestor of HEAD; HEAD is not an ancestor of R6.
    const mo = git(["log", "--format=%H", "-1", "--grep=members-only workspaces and JARC_ADMIN_POLICY wiring"]).trim();
    assert.match(mo, /^[0-9a-f]{40}$/);
    assert.equal(commitGeneration("HEAD", { git, boundaryCommit: mo }), 1);
    assert.equal(commitGeneration(R6, { git, boundaryCommit: git(["rev-parse", "HEAD"]).trim() }), 0);
  });

  test("the committed file sets the boundary; a missing or invalid file fails closed; --boundary only raises it", () => {
    const b = loadBoundary();
    assert.deepEqual([b.boundary, b.boundaryCommit], [1, MO1_DEPLOYED], "the deployed MO1 commit is recorded (full hash)");
    assert.equal(loadBoundary(UNRECORDED.readBoundary).boundaryCommit, null);
    assert.ok(b.denied.includes("a58c4293aaacd1eb09f57560f90e63f2eae27cd2") && b.denied.length === 118, "a58c429, the 48 other undeployed MO1 commits, the 33 on bcffd41, 3 final ffd-line builds and the 33 rebased onto 6f2b232");
    for (const c of ["9ae3273", "c7cb58b", "b5c8f45", "6d377b5"]) assert.ok(b.denied.includes(git(["rev-parse", c]).trim()), `decision C: ${c} denied`);
    assert.throws(() => loadBoundary(() => '{"boundary":"MO1","boundaryCommit":null,"deniedCommits":[{"commit":"a58c429"}]}'), /invalid/, "a short hash on the denylist fails closed");
    const quiet = { git, log: () => {}, exec: railwayWith({ [VARIABLE]: SECRET_LIST }) };
    assert.equal(run(["--commit", "HEAD"], { ...quiet, readBoundary: () => { throw new Error("missing"); } }), 2);
    assert.equal(run(["--commit", "HEAD"], { ...quiet, readBoundary: () => '{"boundary":"M1"}' }), 2);
    assert.equal(run(["--commit", "HEAD"], { ...quiet, readBoundary: () => '{"boundary":"MO1","boundaryCommit":"HEAD"}' }), 2);
    assert.equal(run(["--commit", "HEAD"], { ...quiet, readBoundary: () => '{"boundary":"MO2","boundaryCommit":null}' }), 1, "file boundary MO2 refuses MO1");
    assert.equal(run(["--commit", "HEAD", "--boundary", "MO1"], { ...quiet, readBoundary: () => '{"boundary":"MO2","boundaryCommit":null}' }), 1, "--boundary can't lower it");
    assert.equal(run(["--commit", "HEAD"], { ...quiet, ...RECORDED }), 0);
  });

  // Owner decision C: protection relies on CAPABILITY, not only on the denylist. Synthetic targets (this branch's files with one
  // change, served by a fake git) that are NOT on any denylist (boundary files without deniedCommits).
  test("decision C: unsafe targets not on the denylist are refused by capability; listed deploys need a recorded boundary", () => {
    const lines = [];
    const FILES = { access: "server/src/auth/access.js", check: "server/src/auth/members-only-check.js", server: "server/src/server.js" };
    const fake = (change = {}, { ancestor = true } = {}) => (args) => {
      if (args[0] === "merge-base") { if (!ancestor) throw Object.assign(new Error("not an ancestor"), { status: 1 }); return ""; }
      if (args[0] === "rev-parse") return "f".repeat(40) + "\n"; // a synthetic commit: on no denylist
      const file = args[1].split(":").slice(1).join(":"), key = Object.keys(FILES).find((k) => FILES[k] === file);
      if (!key) throw new Error("no such file");
      const real = git(["show", `HEAD:${file}`]);
      return change[key] ? change[key](real) : real;
    };
    const go = (listed, g, boundaryCommit = null) => { lines.length = 0; return run(["--commit", "HEAD", `--listed=${listed}`], { git: g, log: (l) => lines.push(l), readBoundary: () => JSON.stringify({ boundary: "MO1", boundaryCommit }) }); };
    const noMarker = fake({ access: (s) => s.replace('const MEMBERS_ONLY_ENFORCEMENT = "MO1";', "const NOT_THE_MARKER = 1;") });
    const partial = fake({ check: (s) => s.split('"METADATA_OPEN"').join('"X"') });
    const BOUNDARY = "a".repeat(40);
    // 1. A build without the capability (no enforcement at all): refused while listed, allowed while nothing is listed.
    assert.equal(go("yes", noMarker, BOUNDARY), 1); assert.match(lines.join(" "), /BELOW_BOUNDARY/);
    assert.equal(go("no", noMarker), 0);
    // 2. A partial build (declares enforcement, lacks metadata privacy): refused listed AND unlisted.
    assert.equal(go("yes", partial, BOUNDARY), 1); assert.match(lines.join(" "), /PARTIAL_MEMBERS_ONLY/);
    assert.equal(go("no", partial), 1); assert.match(lines.join(" "), /PARTIAL_MEMBERS_ONLY/);
    // 3. A capable non-descendant once the boundary is recorded: refused listed AND unlisted.
    assert.equal(go("yes", fake({}, { ancestor: false }), BOUNDARY), 1); assert.match(lines.join(" "), /NOT_DESCENDANT_OF_BOUNDARY/);
    assert.equal(go("no", fake({}, { ancestor: false }), BOUNDARY), 1); assert.match(lines.join(" "), /NOT_DESCENDANT_OF_BOUNDARY/);
    // 4. The boundary-recording gap: listed + unrecorded boundary refuses even a capable build; recorded + descendant passes.
    assert.equal(go("yes", fake({}), null), 1); assert.match(lines.join(" "), /BOUNDARY_NOT_RECORDED/);
    assert.equal(go("yes", fake({}), BOUNDARY), 0); assert.match(lines.join(" "), /AT_OR_ABOVE_BOUNDARY/);
    assert.equal(go("no", fake({}), null), 0, "nothing listed: deploying the candidate before recording is allowed (procedure step 1)");
  });
});
