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
//   2. the commit's enforcement generation (commitGeneration, comments and string contents ignored): access.js declares and
//      exports MEMBERS_ONLY_ENFORCEMENT = "MO<n>", members-only-check.js defines and exports the self-check, AND server.js
//      awaits assertMembersOnlyEnforced(app, config) at start-up. Missing any of them = no enforcement (generation 0). Once
//      release-boundary.json records the MO1 commit (boundaryCommit), the commit must also contain it (git ancestry).
//   3. decision, in this order (review 54 I-2, owner decision 6):
//      a. STRICTER RULE, whatever production lists (even nothing, even unknown): a commit on the denylist (release-boundary.json
//         deniedCommits) or a PARTIAL members-only build (it declares MEMBERS_ONLY_ENFORCEMENT but lacks the workspace metadata
//         privacy capability: generation 0 although declared, e.g. the undeployed a58c429) -> REFUSE (exit 1). Such a build would
//         enforce membership once listed later, yet name listed workspaces to Employee Management administrators.
//         A capable commit that doesn't descend from a recorded boundaryCommit -> NOT_DESCENDANT_OF_BOUNDARY (exit 1).
//      b. MANDATORY ROLLBACK FLOOR while production lists something: generation below boundary -> BELOW_BOUNDARY (exit 1); and
//         (owner decision C) boundaryCommit not yet recorded -> BOUNDARY_NOT_RECORDED (exit 1) for EVERY target, so the
//         variable can only be set safely after the deployed MO1 commit is recorded (procedure: EM plan 53 §12.7).
//      c. Nothing listed -> OK (any build without enforcement, e.g. 197f2d9). Unknown production state -> REFUSE (exit 2).
//   The boundary ("MO1") and the boundary commit come from the committed server/scripts/release-boundary.json, never from a
//   Railway variable; --boundary can only raise it.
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

// JavaScript source with its comments replaced by spaces (strings, templates and regular expressions kept), and, with
// blankStrings, the contents of strings and templates blanked too. A small scanner, not a parser (review EM 54 M-1): text in a
// comment (`// await assertMembersOnlyEnforced(app, config)`) or in a string no longer counts as code. If it ever misreads a file,
// the checks below fail, which refuses (fail closed) rather than passes.
function stripComments(src, { blankStrings = false } = {}) {
  const s = String(src), out = [];
  let i = 0, prev = "";
  const regexAllowed = () => !prev || /[(,=:[!&|?{};+\-*%<>~^]$/.test(prev) || /\b(?:return|typeof|case|do|else|in|of|new|delete|void|throw|await|yield)$/.test(prev);
  while (i < s.length) {
    const c = s[i], n = s[i + 1];
    if (c === "/" && n === "/") { while (i < s.length && s[i] !== "\n") { out.push(" "); i += 1; } continue; }
    if (c === "/" && n === "*") { const end = s.indexOf("*/", i + 2), stop = end === -1 ? s.length : end + 2; for (; i < stop; i += 1) out.push(s[i] === "\n" ? "\n" : " "); continue; }
    if (c === "'" || c === '"' || c === "`" || (c === "/" && regexAllowed())) {
      const quote = c, keep = c === "/" || !blankStrings;
      out.push(c); i += 1;
      let inClass = false;
      while (i < s.length) {
        const d = s[i];
        if (d === "\\") { out.push(keep ? d : " ", keep ? (s[i + 1] ?? "") : " "); i += 2; continue; }
        if (quote === "/" && d === "[") inClass = true; else if (quote === "/" && d === "]") inClass = false;
        if (d === quote && !(quote === "/" && inClass)) break;
        if (d === "\n" && quote !== "`") break; // an unterminated string or regex ends at the line
        out.push(keep || d === "\n" ? d : " "); i += 1;
      }
      if (s[i] === quote) { out.push(quote); i += 1; }
      prev = quote;
      continue;
    }
    out.push(c);
    if (!/\s/.test(c)) prev = (/[\w$]/.test(c) && /[\w$]$/.test(prev) ? prev : "") + c;
    i += 1;
  }
  return out.join("");
}

// The enforcement generation a commit would deploy (0 = none), from its files only (never runs its code), comments ignored:
//   access.js                declares const MEMBERS_ONLY_ENFORCEMENT = "MO<n>" (the release marker) AND exports it;
//   members-only-check.js    imports the marker from ./access, defines membersOnlySelfCheck and assertMembersOnlyEnforced and
//                            exports both;
//   server.js                imports assertMembersOnlyEnforced from ./auth/members-only-check and awaits it with (app, config);
//   metadata privacy         access.js defines async hiddenWorkspaceIds( and the self-check uses "METADATA_OPEN" and
//                            "METADATA_MEMBER_HIDDEN" in code (comments stripped).
// The calls and definitions are matched with string contents blanked, so text inside a string doesn't count either.
// boundaryCommit (release-boundary.json, once MO1's commit is recorded): the commit must also contain it
// (git merge-base --is-ancestor); otherwise, or when git can't tell, generation 0.
function commitGeneration(commit, { git = defaultGit, boundaryCommit = null } = {}) {
  if (!/^[0-9A-Za-z][0-9A-Za-z._/-]{0,199}$/.test(String(commit || ""))) throw new Error("Not a commit reference.");
  if (boundaryCommit !== null && !/^[0-9a-f]{7,40}$/.test(String(boundaryCommit))) throw new Error("The boundary commit must be a commit hash.");
  const show = (file) => { try { return git(["show", `${commit}:${file}`]); } catch { return null; } };
  const files = ["server/src/auth/access.js", "server/src/auth/members-only-check.js", "server/src/server.js"].map(show);
  if (files.some((f) => typeof f !== "string")) return 0;
  const [access, check, server] = files.map((f) => stripComments(f));
  const [accessCode, checkCode, serverCode] = files.map((f) => stripComments(f, { blankStrings: true }));
  // MO1 includes workspace metadata privacy (owner decision 2026-12-01, EM plan 53 §12.6): the central filter is defined in
  // Access and the start-up self-check proves it (check 4). The undeployed a58c429 enforces members-only without it: generation 0.
  if (!/\basync\s+hiddenWorkspaceIds\s*\(/.test(accessCode) || !/"METADATA_OPEN"/.test(check) || !/"METADATA_MEMBER_HIDDEN"/.test(check)) return 0;
  const exportsOf = (code) => { const m = /module\.exports\s*=\s*\{([^}]*)\}/.exec(code); return m ? m[1].split(",").map((x) => x.trim().split(":")[0].trim()) : []; };
  const m = /(?:^|[\s;])const\s+MEMBERS_ONLY_ENFORCEMENT\s*=\s*"(MO[1-9]\d{0,3})"\s*;/.exec(access);
  if (!m || !exportsOf(access).includes("MEMBERS_ONLY_ENFORCEMENT")) return 0;
  const imports = (code, name, from) => new RegExp(`const\\s*\\{[^}]*\\b${name}\\b[^}]*\\}\\s*=\\s*require\\(\\s*"${from.replace(/[./]/g, "\\$&")}"\\s*\\)`).test(code);
  if (!imports(check, "MEMBERS_ONLY_ENFORCEMENT", "./access")) return 0;
  if (!/\bfunction\s+membersOnlySelfCheck\s*\(/.test(checkCode) || !/\basync\s+function\s+assertMembersOnlyEnforced\s*\(/.test(checkCode)) return 0;
  if (!["membersOnlySelfCheck", "assertMembersOnlyEnforced"].every((n) => exportsOf(checkCode).includes(n))) return 0;
  if (!imports(server, "assertMembersOnlyEnforced", "./auth/members-only-check") || !/\bawait\s+assertMembersOnlyEnforced\s*\(\s*app\s*,\s*config\s*\)/.test(serverCode)) return 0;
  if (boundaryCommit) { try { git(["merge-base", "--is-ancestor", boundaryCommit, commit]); } catch { return 0; } }
  return generationOf(m[1]);
}

// The committed release boundary (server/scripts/release-boundary.json, not a Railway variable): { boundary: "MO<n>",
// boundaryCommit: null | "<hash>" }. boundaryCommit stays null until the MO1 commit is recorded after its deployment; then every
// deployed commit must contain it. A missing or invalid file is an error (exit 2, fail closed).
function loadBoundary(read = () => require("fs").readFileSync(require("path").join(__dirname, "release-boundary.json"), "utf8")) {
  let data;
  try { data = JSON.parse(read()); } catch { throw new Error("Couldn't read server/scripts/release-boundary.json."); }
  const boundary = generationOf(data?.boundary);
  const boundaryCommit = data?.boundaryCommit ?? null;
  if (!boundary || (boundaryCommit !== null && !/^[0-9a-f]{7,40}$/.test(String(boundaryCommit)))) throw new Error("server/scripts/release-boundary.json is invalid.");
  // deniedCommits (optional): [{ commit: "<40-hex>", reason }] never deployable (rule 3a). Anything malformed fails closed.
  const list = data?.deniedCommits ?? [];
  if (!Array.isArray(list) || list.some((d) => !d || typeof d.commit !== "string" || !/^[0-9a-f]{40}$/.test(d.commit))) throw new Error("server/scripts/release-boundary.json is invalid.");
  return { boundary, boundaryCommit, denied: list.map((d) => d.commit) };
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

// Whether a commit's access.js DECLARES the release marker in code (comments stripped), whatever else it has. With generation 0
// this is a partial members-only build (see the header, rule 3a).
function declaresEnforcement(commit, { git = defaultGit } = {}) {
  if (!/^[0-9A-Za-z][0-9A-Za-z._/-]{0,199}$/.test(String(commit || ""))) throw new Error("Not a commit reference.");
  let access;
  try { access = git(["show", `${commit}:server/src/auth/access.js`]); } catch { return false; }
  return /(?:^|[\s;])const\s+MEMBERS_ONLY_ENFORCEMENT\s*=\s*"MO[1-9]\d{0,3}"\s*;/.test(stripComments(access));
}
// The full hash of a commit reference, or null when git can't resolve it.
function fullHash(commit, { git = defaultGit } = {}) { try { const h = String(git(["rev-parse", "--verify", `${commit}^{commit}`])).trim().toLowerCase(); return /^[0-9a-f]{40}$/.test(h) ? h : null; } catch { return null; } }

// Pure decision. listed: true | false | null; generation: number (0 = none); boundary: number; partial / denied / notDescendant:
// rule 3a (notDescendant, review 55 R-5: the commit has the full capability but doesn't contain the recorded boundaryCommit).
// boundaryRecorded: release-boundary.json has boundaryCommit (owner decision C: while production lists something, a deploy is
// refused until the boundary is recorded — see BOUNDARY_NOT_RECORDED; undefined = not checked, for direct callers of decide()).
function decide({ listed, generation, boundary = 1, partial = false, denied = false, notDescendant = false, boundaryRecorded }) {
  if (notDescendant && !denied) return { ok: false, code: "NOT_DESCENDANT_OF_BOUNDARY", message: "REFUSED whatever production lists: this build has members-only enforcement with metadata privacy, but it doesn't contain the recorded boundary commit (release-boundary.json boundaryCommit). Deploy the boundary commit or a descendant of it." };
  if (denied) return { ok: false, code: "DENIED_COMMIT", message: "REFUSED whatever production lists: this commit is on the denylist in server/scripts/release-boundary.json (deniedCommits). Deploy a reviewed build >= the boundary." };
  if (partial) return { ok: false, code: "PARTIAL_MEMBERS_ONLY", message: `REFUSED whatever production lists: this build declares members-only enforcement but lacks the workspace metadata privacy filter and its start-up check, so once ${VARIABLE} is set it would name members-only workspaces to Employee Management administrators. Deploy a build >= MO${boundary} with metadata privacy.` };
  if (listed === false) return { ok: true, code: "NOTHING_LISTED", message: `Production lists no members-only workspace: any build may be deployed${generation >= boundary ? "" : " (this one is below the members-only boundary: list nothing until a build >= the boundary is live)"}.` };
  if (listed === null) return { ok: false, code: "UNKNOWN_PRODUCTION_STATE", message: `Couldn't read whether production sets ${VARIABLE} (Railway CLI missing, not logged in or not linked). Refusing (fail closed). Check in Railway, then re-run with --listed=no or --listed=yes.` };
  if (generation >= boundary && boundaryRecorded === false) return { ok: false, code: "BOUNDARY_NOT_RECORDED", message: "REFUSED: production lists members-only workspaces but server/scripts/release-boundary.json has no boundaryCommit. Record the deployed MO1 commit there (a reviewed change, deployed) BEFORE setting the variable; until then no deploy is allowed while anything is listed." };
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
  const out = { boundary: null, service: "jarc-database", environment: "production", deployBranch: DEPLOY_BRANCH, listed: undefined, commit: null, prePush: false };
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

// → exit code. deps: { git, exec, stdin, log, readBoundary }. The boundary is the committed release-boundary.json; --boundary can
// only raise it, never lower it.
function run(argv, { git = defaultGit, exec = defaultRailway, stdin = "", log = (line) => process.stderr.write(`${line}\n`), readBoundary } = {}) {
  let opts, file;
  try { opts = parseArgs(argv); file = loadBoundary(readBoundary); } catch (error) { log(`release-preflight: ${error.message}`); return 2; }
  opts.boundary = Math.max(file.boundary, opts.boundary || 0);
  const commits = opts.prePush ? deployUpdates(stdin, opts.deployBranch) : opts.commit ? [opts.commit] : [];
  if (!commits.length) { if (!opts.prePush) log("release-preflight: give --commit <sha|ref> (or use --pre-push)."); return opts.prePush ? 0 : 2; }
  const listed = opts.listed !== undefined ? opts.listed : productionListed({ service: opts.service, environment: opts.environment, exec });
  let code = 0;
  for (const commit of commits) {
    let generation;
    let partial = false, denied = false, notDescendant = false;
    try {
      // Capability first (the commit's own files), then the recorded boundary's ancestry: a capable commit that isn't a descendant
      // is NOT_DESCENDANT_OF_BOUNDARY, never misreported as partial (review 55 R-5).
      const capability = commitGeneration(commit, { git });
      generation = capability && file.boundaryCommit ? commitGeneration(commit, { git, boundaryCommit: file.boundaryCommit }) : capability;
      notDescendant = capability > 0 && generation === 0;
      partial = capability === 0 && declaresEnforcement(commit, { git });
      const hash = file.denied.length ? fullHash(commit, { git }) : null;
      denied = Boolean(hash && file.denied.includes(hash));
    } catch (error) { log(`release-preflight: ${error.message}`); return 2; }
    const d = decide({ listed, generation, boundary: opts.boundary, partial, denied, notDescendant, boundaryRecorded: Boolean(file.boundaryCommit) });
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

module.exports = { run, decide, commitGeneration, declaresEnforcement, fullHash,productionListed, deployUpdates, parseArgs, generationOf, defaultRailway, stripComments, loadBoundary, VARIABLE, DEPLOY_BRANCH };
