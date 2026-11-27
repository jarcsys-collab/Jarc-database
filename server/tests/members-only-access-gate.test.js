// CI-style gate (review EM 54 M-2, spec 53 §6.3): workspace decisions go through Access (roleIn / check / workspace / board /
// visibleRoles / seesWorkspace / sharedIn) or AuthzContext, never through the raw shared-access switch. The start-up self-check
// (auth/members-only-check.js) proves the Access class; this proves no NEW code reads around it. It scans server/src (comments
// ignored) for:
//   shared     a read of the raw switch: access.shared, this.access.shared, #access.shared, access["shared"], this.shared
//   policy     the "development_shared" policy literal (deciding from the policy name instead of Access)
//   beta       .betaOpenEditing (the other half of the switch)
// Every file that may read them is listed below with the exact number of reads and why. A new read anywhere, or an extra read in a
// listed file, fails this test: route it through access.sharedIn(workspaceId) / roleIn() instead (they honour members-only
// workspaces), or, if it really is display or wiring only, add it here in a reviewed change.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { stripComments } = require("../scripts/release-preflight");

const SRC = path.join(__dirname, "..", "src");
const PATTERNS = {
  shared: /(?:\baccess|#access|\bthis)\s*(?:\.\s*shared\b(?!In)|\[\s*["'`]shared["'`]\s*\])/g,
  policy: /["'`]development_shared["'`]/g,
  beta: /\.\s*betaOpenEditing\b/g
};
// file (relative to server/src) -> { pattern: exact count }, with the reason.
const ALLOWED = {
  // The Access class itself: defines the switch and every members-only-aware decision built on it.
  "auth/access.js": { shared: 6, policy: 3, beta: 3 },
  // AuthzContext (the shadow evaluator): mirrors Access.globalRole; members-only rows are handled by its real-role inputs.
  "auth/authz-context.js": { shared: 3 },
  // The start-up self-check: builds probe Access instances under each policy to prove enforcement.
  "auth/members-only-check.js": { policy: 1, beta: 1 },
  // Configuration parsing: reads the variables and validates them (no decision).
  "config/index.js": { policy: 1, beta: 0 },
  // Start-up: passes the settings to createApp and logs warnings about them (wiring and display).
  "server.js": { policy: 2, beta: 4 },
  // Sign-in answer: reports the flag to the browser (display; decisions come from canManageWorkspaces()).
  "routes/auth.js": { beta: 1 },
  // monday.com migration CLI: warns that staged access has no effect under shared access (display).
  "migration/monday/access-stages.js": { policy: 1, beta: 1 },
  // Employee Management: checks it received an Access instance; reports the policy; access-admin warns about shared access.
  "employees/access-admin.js": { shared: 2 },
  "employees/jarc-access.js": { shared: 2, beta: 1 },
  // System Health: reports the switch (display only).
  "routes/system-health.js": { shared: 1, beta: 1 },
  // API tokens: sharedRole(), only reached through roleOf / requireIssuer / options, each guarded by membersOnlyWorkspace().
  "services/api-token-service.js": { shared: 1 },
  // Comments: fallback for an older Access without sharedIn (the app always has it).
  "services/comment-service.js": { shared: 1 }
};

const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith(".js") ? [path.join(dir, e.name)] : []));
const scan = () => {
  const found = {};
  for (const file of walk(SRC)) {
    const code = stripComments(fs.readFileSync(file, "utf8"));
    const counts = {};
    for (const [name, re] of Object.entries(PATTERNS)) { const n = (code.match(re) || []).length; if (n) counts[name] = n; }
    if (Object.keys(counts).length) found[path.relative(SRC, file).split(path.sep).join("/")] = counts;
  }
  return found;
};
const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, n]) => n));

describe("members-only gate: no workspace decision reads the shared-access switch around Access (EM 54 M-2)", () => {
  test("every read of access.shared / development_shared / betaOpenEditing in server/src is in the reviewed list", () => {
    const found = scan();
    const unexpected = Object.keys(found).filter((f) => !ALLOWED[f]);
    assert.deepEqual(unexpected, [], `New reads of the shared-access switch outside Access: ${JSON.stringify(Object.fromEntries(unexpected.map((f) => [f, found[f]])))}. Use access.sharedIn(workspaceId) / roleIn() instead.`);
    for (const [file, counts] of Object.entries(ALLOWED)) assert.deepEqual(found[file] || {}, clean(counts), `${file}: the number of reads changed; review it and update ALLOWED.`);
  });

  test("the gate catches the shortcuts it is meant to catch, and ignores comments and sharedIn()", () => {
    const hits = (src) => Object.fromEntries(Object.entries(PATTERNS).map(([k, re]) => [k, (stripComments(src).match(re) || []).length]).filter(([, n]) => n));
    assert.deepEqual(hits("if (req.app.locals.access.shared) return true;"), { shared: 1 });
    assert.deepEqual(hits("const ok = this.access.shared || x;"), { shared: 1 });
    assert.deepEqual(hits('if (access["shared"]) go();'), { shared: 1 });
    assert.deepEqual(hits('if (config.accessPolicy === "development_shared") go();'), { policy: 1 });
    assert.deepEqual(hits("if (config.betaOpenEditing) go();"), { beta: 1 });
    assert.deepEqual(hits("// access.shared is never read here\nif (access.sharedIn(id)) go();"), {});
  });
});
