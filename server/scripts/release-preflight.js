#!/usr/bin/env node
// Release preflight: members-only rollback boundary (EM plan 53 §10 / §12, owner decision "rollback protection"). LOCAL and
// OPTIONAL: nothing installs it, nothing in the app or on Railway reads it, it adds no variable and no infrastructure.
//
// Problem: once JARC_MEMBERS_ONLY_WORKSPACE_IDS is set in production, any build BELOW the boundary (MO1) silently ignores it and
// re-opens the listed workspaces to every employee. Builds >= MO1 protect themselves (start-up self-check, fail closed); older
// builds can't, because they don't know the variable. So the only place to stop an old build is BEFORE it is deployed.
//
// What it checks, for a commit about to be deployed:
//   1. production state: is JARC_MEMBERS_ONLY_WORKSPACE_IDS set (non-empty)? Read with the Railway CLI
//      (railway variables --service <service> --environment production --json). Only presence is used; the value is never
//      printed, logged or kept. If it can't be read: UNKNOWN, which refuses (fail closed) unless --listed=no|yes is given.
//   2. the commit's enforcement generation: `git show <commit>:server/src/auth/access.js` declares MEMBERS_ONLY_ENFORCEMENT =
//      "MO<n>", AND the same commit has server/src/auth/members-only-check.js and server.js calls assertMembersOnlyEnforced.
//      Missing any of them = no enforcement (generation 0).
//   3. decision: nothing listed -> OK (any build). Listed + generation >= boundary -> OK. Listed + below -> REFUSE.
//
// Use:
//   node server/scripts/release-preflight.js --commit <sha|ref>      check one commit (exit 0 ok, 1 refused, 2 unknown / error)
//       [--listed=yes|no] [--boundary MO1] [--service jarc-database] [--environment production]
//   As an optional git pre-push hook in YOUR clone (not installed by anything; see .git/hooks/pre-push.sample for the format):
//       #!/bin/sh
//       exec node server/scripts/release-preflight.js --pre-push "$@"
//     It reads git's "<local ref> <local sha> <remote ref> <remote sha>" lines from stdin and checks every update of the deploy
//     branch (--deploy-branch, default backend-stage-12-entra); other branches pass untouched.
//
// LIMITS (also in EM plan 53 §12): it protects only the git-push path from a clone that has the hook. It does NOT stop:
// Railway dashboard "Redeploy" / "Rollback" of an older deployment, `railway redeploy` / `railway up` from the CLI, a push with
// --no-verify or from a clone without the hook, a merge or edit made on GitHub's website, or a change of the variable itself.
// Those stay procedural: check System Health access.membersOnly.enforcement ("MO1" or later) of the target deployment before
// any rollback; never roll back below the recorded boundary while anything is listed.
"use strict";
const { execFileSync } = require("child_process");

const DEPLOY_BRANCH = "backend-stage-12-entra";
const VARIABLE = "JARC_MEMBERS_ONLY_WORKSPACE_IDS";
const ZERO = /^0{40}$/;

// "MO1" -> 1; anything else -> null.
const generationOf = (label) => { const m = /^MO([1-9]\d{0,3})$/.exec(String(label || "")); return m ? Number(m[1]) : null; };

// The enforcement generation a commit would deploy (0 = none), from its files only (never runs its code).
function commitGeneration(commit, { git = defaultGit } = {}) {
  if (!/^[0-9A-Za-z][0-9A-Za-z._/-]{0,199}$/.test(String(commit || ""))) throw new Error("Not a commit reference.");
  const show = (file) => { try { return git(["show", `${commit}:${file}`]); } catch { return null; } };
  const access = show("server/src/auth/access.js");
  const m = access && /const MEMBERS_ONLY_ENFORCEMENT = "(MO[1-9]\d{0,3})";/.exec(access);
  if (!m) return 0;
  const check = show("server/src/auth/members-only-check.js");
  const server = show("server/src/server.js");
  if (!check || !/function membersOnlySelfCheck\(/.test(check) || !server || !/await assertMembersOnlyEnforced\(app, config\)/.test(server)) return 0;
  return generationOf(m[1]);
}

// Whether production lists anything: true | false | null (unknown). Never returns or prints the value.
function productionListed({ service = "jarc-database", environment = "production", exec = defaultRailway } = {}) {
  let raw;
  try { raw = exec(["variables", "--service", service, "--environment", environment, "--json"]); } catch { return null; }
  let vars;
  try { vars = JSON.parse(raw); } catch { return null; }
  if (!vars || typeof vars !== "object" || Array.isArray(vars)) return null;
  const value = vars[VARIABLE];
  return typeof value === "string" ? value.trim() !== "" : value === undefined || value === null ? false : null;
}

// Pure decision. listed: true | false | null; generation: number (0 = none); boundary: number.
function decide({ listed, generation, boundary = 1 }) {
  if (listed === false) return { ok: true, code: "NOTHING_LISTED", message: `Production lists no members-only workspace: any build may be deployed${generation >= boundary ? "" : " (this one is below the members-only boundary: list nothing until a build >= the boundary is live)"}.` };
  if (listed === null) return { ok: false, code: "UNKNOWN_PRODUCTION_STATE", message: `Couldn't read whether production sets ${VARIABLE} (Railway CLI missing, not logged in or not linked). Refusing (fail closed). Check in Railway, then re-run with --listed=no or --listed=yes.` };
  if (generation >= boundary) return { ok: true, code: "AT_OR_ABOVE_BOUNDARY", message: `Production lists members-only workspaces; this build enforces them (MO${generation} >= MO${boundary}).` };
  return { ok: false, code: "BELOW_BOUNDARY", message: `REFUSED: production lists members-only workspaces and this build ${generation ? `is MO${generation}, below MO${boundary}` : "has no members-only enforcement"}. Deploying it would re-open them to every employee. Deploy a build >= MO${boundary}, or (approved) remove ${VARIABLE} first.` };
}

// git pre-push stdin -> the commits that would update the deploy branch.
function deployUpdates(stdin, deployBranch = DEPLOY_BRANCH) {
  return String(stdin || "").split(/\r?\n/).map((l) => l.trim().split(/\s+/)).filter((p) => p.length === 4)
    .filter(([, localSha, remoteRef]) => remoteRef === `refs/heads/${deployBranch}` && !ZERO.test(localSha))
    .map(([, localSha]) => localSha);
}

function defaultGit(args) { return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 16 * 1024 * 1024 }); }
// Railway CLI arguments are fixed words or validated names only: letters, digits, "_", "." and "-" (no space, quote, %, !, ^, &, |,
// <, > or anything else cmd.exe would interpret). Anything else is refused before a process starts.
const SAFE_ARG = /^[A-Za-z0-9_.-]{1,100}$/;
const safeArgs = (args) => { if (!Array.isArray(args) || !args.length || args.some((a) => typeof a !== "string" || !SAFE_ARG.test(a))) throw new Error("Unsafe Railway CLI argument."); return args; };
// Runs the Railway CLI and returns its stdout (stderr is discarded, so nothing it prints about variables is shown).
// Windows (review EM 54 I-2): the npm install of the CLI is a railway.cmd shim, and Node >= 18.20.2 / 20.12.2 refuses to start a
// .cmd without a shell (EINVAL). So: a real railway.exe on PATH first (no shell); if there is none (ENOENT) or it can't start
// (EINVAL), the CLI through %SystemRoot%\System32\cmd.exe /d /s /c "railway <args>", with the validated words above and
// windowsVerbatimArguments (no other quoting layer). Any other failure, a non-zero exit or a timeout throws: the caller then
// answers UNKNOWN (fail closed). deps (tests): platform, env, run (execFileSync).
function defaultRailway(args, { platform = process.platform, env = process.env, run = execFileSync } = {}) {
  safeArgs(args);
  const options = { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30000, shell: false, env, windowsHide: true };
  if (platform !== "win32") return run("railway", args, options);
  try { return run("railway.exe", args, options); } catch (error) { if (error.code !== "ENOENT" && error.code !== "EINVAL") throw error; }
  const cmd = `${env.SystemRoot || env.SYSTEMROOT || "C:\\Windows"}\\System32\\cmd.exe`;
  return run(cmd, ["/d", "/s", "/c", `"railway ${args.join(" ")}"`], { ...options, windowsVerbatimArguments: true });
}

function parseArgs(argv) {
  const out = { boundary: 1, service: "jarc-database", environment: "production", deployBranch: DEPLOY_BRANCH, listed: undefined, commit: null, prePush: false };
  for (let i = 0; i < argv.length; i += 1) {
    const [flag, inline] = argv[i].split(/=(.*)/s, 2);
    const value = () => (inline !== undefined ? inline : argv[++i]);
    if (flag === "--pre-push") out.prePush = true;
    else if (flag === "--commit") out.commit = value();
    else if (flag === "--listed") { const v = value(); if (!["yes", "no"].includes(v)) throw new Error("--listed must be yes or no."); out.listed = v === "yes"; }
    else if (flag === "--boundary") { const g = generationOf(value()); if (!g) throw new Error("--boundary must look like MO1."); out.boundary = g; }
    else if (flag === "--service") { out.service = value(); if (!SAFE_ARG.test(String(out.service))) throw new Error("--service must be a Railway name (letters, digits, _ . -)."); }
    else if (flag === "--environment") { out.environment = value(); if (!SAFE_ARG.test(String(out.environment))) throw new Error("--environment must be a Railway name (letters, digits, _ . -)."); }
    else if (flag === "--deploy-branch") out.deployBranch = value();
    else if (out.prePush && !flag.startsWith("--")) continue; // git passes <remote name> <remote url>
    else throw new Error(`Unknown option ${flag}.`);
  }
  return out;
}

// → exit code. deps: { git, exec, stdin, log }.
function run(argv, { git = defaultGit, exec = defaultRailway, stdin = "", log = (line) => process.stderr.write(`${line}\n`) } = {}) {
  let opts;
  try { opts = parseArgs(argv); } catch (error) { log(`release-preflight: ${error.message}`); return 2; }
  const commits = opts.prePush ? deployUpdates(stdin, opts.deployBranch) : opts.commit ? [opts.commit] : [];
  if (!commits.length) { if (!opts.prePush) log("release-preflight: give --commit <sha|ref> (or use --pre-push)."); return opts.prePush ? 0 : 2; }
  const listed = opts.listed !== undefined ? opts.listed : productionListed({ service: opts.service, environment: opts.environment, exec });
  let code = 0;
  for (const commit of commits) {
    let generation;
    try { generation = commitGeneration(commit, { git }); } catch (error) { log(`release-preflight: ${error.message}`); return 2; }
    const d = decide({ listed, generation, boundary: opts.boundary });
    log(`release-preflight ${String(commit).slice(0, 12)}: ${d.code}. ${d.message}`);
    if (!d.ok) code = Math.max(code, d.code === "UNKNOWN_PRODUCTION_STATE" ? 2 : 1);
  }
  return code;
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  if (argv.includes("--pre-push")) {
    let stdin = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => { stdin += c; });
    process.stdin.on("end", () => { process.exitCode = run(argv, { stdin }); });
  } else process.exitCode = run(argv);
}

module.exports = { run, decide, commitGeneration, productionListed, deployUpdates, parseArgs, generationOf, defaultRailway, VARIABLE, DEPLOY_BRANCH };
