// Members-only enforcement self-check (EM plan 53 §10, owner decision D "fail closed"). Run at start-up, before the server
// listens, whenever JARC_MEMBERS_ONLY_WORKSPACE_IDS lists anything: if this build can't prove that a listed workspace is closed to
// a non-member, server.js refuses to start (Railway keeps the previous deployment serving), so a broken or partial build can never
// serve a listed workspace openly. Unset list: skipped (nothing to enforce, today's behaviour).
//
// What it proves, on a synthetic in-memory copy (no database, no real IDs), with the SAME Access class and options as the app:
//   1. every configured id is recognised as listed and shared access doesn't apply to it (the list actually reached Access);
//   2. under the configured policy AND under development_shared (the case the list exists for), for a non-member: roleIn null,
//      check() → 404, visibleRoles leaves it out (unlisted stays visible), seesWorkspace false, board → 404; AuthzContext agrees
//      (workspaceRole null, not in visibleWorkspaceIds, canBoard false) and token mode gives no role; a real MEMBER keeps MEMBER;
//   3. a listed workspace named with the validation marker is a validation workspace (never token-issuable);
//   4. workspace metadata privacy (hiddenWorkspaceIds): hidden from a non-member administrator and an API key, shown to a member
//      and a JARC administrator, never for an unlisted workspace.
// Result: { ok, enforcement, checks, failures: [code] } — codes only, never an id.
const { ObjectId } = require("mongodb");
const { MEMBERS_ONLY_ENFORCEMENT, VALIDATION_PREFIX } = require("./access");
const { CAP } = require("./capabilities");

const hex = (id) => (typeof id === "string" ? id : id.toHexString());

function probeRepos({ listed, open, listedBoard, openBoard, member }) {
  const workspaces = [{ _id: listed, name: `${VALIDATION_PREFIX}SELF-CHECK` }, { _id: open, name: "Self-check open" }];
  const boards = [{ _id: listedBoard, workspaceId: listed, name: "Self-check board" }, { _id: openBoard, workspaceId: open, name: "Self-check open board" }];
  const rows = [{ workspaceId: listed, userId: member, role: "MEMBER", status: "active" }];
  const same = (a, b) => hex(a) === hex(b);
  return {
    memberships: { findActive: async (ws, user) => rows.find((r) => same(r.workspaceId, ws) && same(r.userId, user)) || null, listForUser: async (user) => rows.filter((r) => same(r.userId, user)) },
    workspaces: { list: async () => workspaces, findById: async (id) => workspaces.find((w) => same(w._id, id)) || null },
    boards: { findById: async (id) => boards.find((b) => same(b._id, id)) || null, findManyByIds: async (ids) => boards.filter((b) => ids.some((i) => same(i, b._id))) }
  };
}

async function membersOnlySelfCheck(access) {
  const failures = [];
  const configured = typeof access?.membersOnlyIds?.values === "function" ? access.membersOnlyIds.values() : null;
  if (!configured) return Object.freeze({ ok: false, enforcement: null, checks: 0, failures: ["NO_MEMBERS_ONLY_SUPPORT"] });
  if (!configured.length) return Object.freeze({ ok: true, skipped: true, enforcement: MEMBERS_ONLY_ENFORCEMENT, checks: 0, failures: [] });
  let checks = 0;
  const expect = (condition, code) => { checks += 1; if (!condition) failures.push(code); };
  const rejects404 = (promise) => promise.then(() => false, (error) => error?.status === 404);
  try {
    // 1. The configured list reached Access.
    for (const id of configured) expect(access.membersOnlyWorkspace(id) === true && access.sharedIn(id) === false, "CONFIGURED_ID_NOT_ENFORCED");
    // 2. Behaviour on a synthetic copy, under the configured policy and under development_shared.
    const ids = { listed: new ObjectId(), open: new ObjectId(), listedBoard: new ObjectId(), openBoard: new ObjectId(), member: new ObjectId() };
    const outsider = { userId: new ObjectId(), isSystemAdmin: false, kind: "entra" };
    const member = { userId: ids.member, isSystemAdmin: false, kind: "entra" };
    const Ctor = access.constructor;
    for (const policy of [...new Set([access.configured?.policy || access.policy, "development_shared"])]) {
      const probe = new Ctor(probeRepos(ids), { policy, betaOpenEditing: policy === access.configured?.policy ? Boolean(access.configured?.betaOpenEditing) : false, accountMode: access.accountMode === "enforced" ? "off" : access.accountMode || "off", membersOnly: [ids.listed.toHexString()], membersOnlyTokenIssuance: access.membersOnlyTokenIssuance || "off" });
      expect(probe.membersOnlyWorkspace(ids.listed) && !probe.sharedIn(ids.listed), "PROBE_NOT_LISTED");
      expect(await probe.roleIn(outsider, ids.listed) === null, "ROLE_IN_OPEN");
      expect(await rejects404(probe.workspace(outsider, ids.listed, "VIEWER")), "WORKSPACE_NOT_404");
      expect(await rejects404(probe.check(outsider, ids.listed, "WORKSPACE_ADMIN", "workspace", { membershipOnly: true })), "MEMBERS_ROUTE_NOT_404");
      expect(await rejects404(probe.board(outsider, ids.listedBoard, "VIEWER")), "BOARD_NOT_404");
      const roles = await probe.visibleRoles(outsider);
      expect(roles instanceof Map && !roles.has(ids.listed.toHexString()) && !probe.seesWorkspace(roles, ids.listed), "VISIBLE_ROLES_OPEN");
      if (probe.shared) expect(roles instanceof Map && roles.has(ids.open.toHexString()), "UNLISTED_HIDDEN");
      const ctx = probe.context(outsider);
      await ctx.visibility();
      expect(ctx.workspaceRole(ids.listed) === null, "CONTEXT_ROLE_OPEN");
      const visible = ctx.visibleWorkspaceIds();
      expect(visible !== null && !visible.has(ids.listed.toHexString()), "CONTEXT_VISIBLE_OPEN");
      expect(await ctx.canBoard(CAP.BOARD_VIEW, ids.listedBoard) === false, "CONTEXT_BOARD_OPEN");
      const tctx = probe.context(outsider, { mode: "token", boardIds: [ids.listedBoard], workspaceIds: [ids.listed] });
      await tctx.visibility();
      expect(tctx.workspaceRole(ids.listed) === null, "TOKEN_ROLE_OPEN");
      expect(await probe.roleIn(member, ids.listed) === "MEMBER", "MEMBER_LOST");
      // 3. The validation marker.
      expect(probe.validationWorkspace({ _id: ids.listed, name: `${VALIDATION_PREFIX}SELF-CHECK` }) === true && probe.validationWorkspace({ _id: ids.open, name: `${VALIDATION_PREFIX}X` }) === false, "VALIDATION_MARKER");
      // The marker's normalization works in THIS runtime (Unicode data present): NBSP + lower case, full-width, look-alike and
      // zero-width spellings still count, a listed workspace without a readable name counts, an ordinary name doesn't.
      const cp = (...points) => String.fromCodePoint(...points);
      // NBSP + lower case; full-width "ZZ-SYNTH-"; Greek capital zeta for Z; zero-width space inside + non-breaking hyphens.
      const variants = [`${cp(0xa0)}${VALIDATION_PREFIX.toLowerCase()}x`, `${cp(0xff3a, 0xff3a, 0xff0d, 0xff33, 0xff39, 0xff2e, 0xff34, 0xff28, 0xff0d)}x`, `${cp(0x396)}Z-SYNTH-x`, `Z${cp(0x200b)}Z${cp(0x2011)}SYNTH${cp(0x2011)}x`];
      expect(variants.every((name) => probe.validationWorkspace({ _id: ids.listed, name })) && probe.validationWorkspace({ _id: ids.listed }) === true && probe.validationWorkspace({ _id: ids.listed, name: "Self-check open" }) === false, "VALIDATION_MARKER_NORMALIZATION");
      // 4. Workspace metadata privacy (owner decision 2026-12-01): the listed workspace's name / ID is hidden from a non-member
      //    administrator (EM / API administrator without JARC.Admin) and from an API key, shown to a member and a JARC
      //    administrator; an unlisted workspace is never hidden.
      const hiddenFrom = async (actor) => (typeof probe.hiddenWorkspaceIds === "function" ? probe.hiddenWorkspaceIds(actor) : null);
      const outsiderHidden = await hiddenFrom(outsider), memberHidden = await hiddenFrom(member), tokenHidden = await hiddenFrom({ ...member, kind: "api_token_owner" });
      expect(Boolean(outsiderHidden?.has(ids.listed.toHexString())) && !outsiderHidden.has(ids.open.toHexString()) && Boolean(tokenHidden?.has(ids.listed.toHexString())), "METADATA_OPEN");
      expect(memberHidden?.size === 0 && (await hiddenFrom({ ...outsider, isSystemAdmin: true }))?.size === 0, "METADATA_MEMBER_HIDDEN");
    }
  } catch (error) {
    failures.push(`ERROR_${String(error?.name || "Error").replace(/[^A-Za-z]/g, "").toUpperCase().slice(0, 30)}`);
  }
  return Object.freeze({ ok: failures.length === 0, enforcement: MEMBERS_ONLY_ENFORCEMENT, checks, failures: Object.freeze([...new Set(failures)]) });
}

// server.js, before listening: with a list configured, a failed (or impossible) self-check stops start-up with a ConfigError.
async function assertMembersOnlyEnforced(app, config, { log = console.log } = {}) {
  if (!config?.membersOnly?.workspaceIds?.length) return null;
  const check = typeof app?.locals?.membersOnlyCheck === "function" ? await app.locals.membersOnlyCheck() : { ok: false, failures: ["NO_RESOURCE_API"] };
  if (!check.ok) {
    const error = new Error(`Members-only enforcement self-check failed (${check.failures.join(", ")}): refusing to start while JARC_MEMBERS_ONLY_WORKSPACE_IDS is set.`);
    error.name = "ConfigError";
    throw error;
  }
  log(`Members-only enforcement ${check.enforcement}: self-check passed (${check.checks} checks).`);
  return check;
}

module.exports = { membersOnlySelfCheck, assertMembersOnlyEnforced };
