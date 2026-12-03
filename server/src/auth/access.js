// Workspace authorization. Every check starts from the stored resource: a board or record is loaded first and its
// workspace is taken from the database, never from an ID the browser sent.
//
//   VIEWER < MEMBER < WORKSPACE_ADMIN (per workspace, from workspaceMembers)  <  SYSTEM_ADMIN (Entra app role)
//
// Not a member → 404 (as if it didn't exist, so other workspaces can't be discovered).
// Member without the required role → 403 FORBIDDEN.
// AUTH_MODE=dev: the development actor is the local developer and is treated as SYSTEM_ADMIN (development only).
//
// ACCESS_POLICY (config/index.js):
//   role_based          (default, and whenever the setting is unset or unknown) everything above.
//   development_shared  DEVELOPMENT COLLABORATION: every signed-in employee of the configured tenant is a
//                       WORKSPACE_ADMIN in every workspace and can create and delete workspaces. Unchanged: imports stay
//                       SYSTEM_ADMIN only, and membership changes still need a real WORKSPACE_ADMIN membership (or
//                       SYSTEM_ADMIN), so nothing granted here survives a switch back to role_based.
//
// JARC_BETA_OPEN_EDITING=true (TEMPORARY beta testing; off unless exactly "true"): with either policy, every signed-in
// employee of the configured tenant may create, edit, organise and delete content in every workspace — the same open
// access as development_shared, granted at check time and never stored. Unchanged even then: JARC administrator
// actions (imports, integrations), membership changes and comment moderation (both need a real membership or the
// JARC.Admin role), read-only synchronized boards, version checks, CSRF, validation and rate limits. Turning it off
// restores the configured policy immediately.
//
// ACCOUNT_MANAGEMENT=enforced (Phase M4.3, auth/accounts.js) replaces both open-access settings: development_shared and
// beta open editing are IGNORED (reported as overridden), SYSTEM_ADMIN is only an active Super Admin account, and every
// membership role is capped by the person's global account role (VIEWER accounts are read-only everywhere). Pending
// and blocked accounts see nothing. Legacy users (no account yet) keep exactly their membership roles (role_based).
// staged and off: unchanged from the rules above.
//
// JARC_MEMBERS_ONLY_WORKSPACE_IDS (membersOnly; EM plan 53, Column plan 21 §1.2): in a LISTED workspace shared access does not
// apply. roleIn takes the role_based branch there (SYSTEM_ADMIN first, else the real active membership, account-capped), so a
// non-member gets 404 on every route (members routes included: 404, not the shared-access 403), the workspace is absent from
// visibleRoles (a Map then, even under shared access) and therefore from every list, search, activity feed and live update that
// derives from it. Deleting a listed workspace needs SYSTEM_ADMIN (role_based rule). Creating workspaces is unchanged (a new
// workspace is unlisted). Empty list (default) = byte-for-byte the rules above. AuthzContext (authz-context.js) applies the same
// set through membersOnlyWorkspace(); tests/authz-parity.test.js and tests/members-only-workspaces.test.js keep the two equal.
// membersOnlyTokenIssuance: "off" | "workspace_admins" (services/api-token-service.js).
//
// WORKSPACE METADATA PRIVACY (owner decision 2026-12-01, EM plan 53 §12.6): the NAME, ID and counts of a LISTED workspace appear in
// administrative views (Employee Management, API key administration, token API /me) only to someone who may see them:
//   - the designated Super Admin: an active Super Admin account (ACCOUNT_MANAGEMENT staged / enforced) or the configured
//     JARC_SUPER_ADMIN_TENANT_ID + JARC_SUPER_ADMIN_OBJECT_ID identity (a signed-in Entra session only);
//   - a JARC administrator as the code decides it today: actor.isSystemAdmin, which session.js / routes/auth.js take from the
//     centralized adminFlags (JARC_ADMIN_POLICY claim | observe = the JARC.Admin claim; list = claim AND listed; ACCOUNT_MANAGEMENT
//     enforced = an active Super Admin account);
//   - a real ACTIVE member of that workspace (membership role still usable after the account cap).
// Nobody else: Employee Management administrators or viewers, API administrators and ordinary employees who are none of the
// above, and API keys (kind api_token_owner: their scope decides, never their owner's admin standing). Seeing metadata never
// grants the workspace's records (those follow roleIn / visibleRoles above). hiddenWorkspaceIds() is the ONE filter every
// administrative surface uses; with nothing listed it returns an empty set without reading anything (byte-for-byte today).
const { ApiError } = require("../middleware/errors");
const { notFound } = require("../services/shared");
const { capWorkspaceRole, isActiveSuperAdmin } = require("./accounts");
const { AuthzContext } = require("./authz-context");

const RANK = Object.freeze({ VIEWER: 1, MEMBER: 2, WORKSPACE_ADMIN: 3, SYSTEM_ADMIN: 4 });
const ACCESS_POLICIES = Object.freeze(["role_based", "development_shared"]);
const lowerHex = (id) => {
  if (id === null || id === undefined) return null;
  if (typeof id === "string") return id.toLowerCase();
  try { return typeof id.toHexString === "function" ? String(id.toHexString()).toLowerCase() : null; } catch { return null; }
};
const sameId = (a, b) => Boolean(a && b) && (typeof a.equals === "function" ? a.equals(b) : String(a) === String(b));
const forbidden = (message = "You don't have permission to do this in this workspace.") => new ApiError(403, "FORBIDDEN", message);
// The synthetic-validation marker (Column plan 21 §1, EM plan 53 §9/§12): auth/validation-marker.js (broad, fails closed; it
// matters only for a LISTED workspace and only ever adds restrictions).
const { VALIDATION_PREFIX, hasValidationMarker, normalizeMarkerName } = require("./validation-marker");
// Members-only enforcement generation (EM plan 53 §10 rollback boundary): the first release that enforces
// JARC_MEMBERS_ONLY_WORKSPACE_IDS reports "MO1" (System Health, start-up log). A release that doesn't report it must never serve
// while a listed workspace holds restricted data.
const MEMBERS_ONLY_ENFORCEMENT = "MO1";
// hiddenWorkspaceIds() with nothing hidden (read it with .size / .has only).
const NO_HIDDEN = Object.freeze({ size: 0, has: () => false, [Symbol.iterator]: () => [][Symbol.iterator]() });
const lowerText = (v) => (typeof v === "string" ? v.toLowerCase() : null);

class Access {
  constructor(repos, { policy = "role_based", betaOpenEditing = false, accountMode = "off", membersOnly = [], membersOnlyTokenIssuance = "off", superAdmin = null, logger = null } = {}) {
    if (!ACCESS_POLICIES.includes(policy)) throw new Error(`Unknown access policy: ${policy}`);
    if (!["off", "staged", "enforced"].includes(accountMode)) throw new Error(`Unknown account management mode: ${accountMode}`);
    if (!membersOnly || typeof membersOnly[Symbol.iterator] !== "function" || [...membersOnly].some((id) => typeof id !== "string" || !/^[0-9a-f]{24}$/.test(id))) throw new Error("membersOnly must list workspace IDs (24 lower-case hex).");
    if (!["off", "workspace_admins"].includes(membersOnlyTokenIssuance)) throw new Error(`Unknown members-only token issuance: ${membersOnlyTokenIssuance}`);
    this.repos = repos;
    this.logger = logger;
    // Records seen with a workspace copy that differs from their board's (see record()).
    this.drift = { count: 0, boards: new Set() };
    this.accountMode = accountMode;
    this.enforced = accountMode === "enforced";
    // What the environment asked for, and what is in effect (enforced accounts switch open access off).
    this.configured = Object.freeze({ policy, betaOpenEditing: betaOpenEditing === true });
    this.policy = this.enforced ? "role_based" : policy;
    this.betaOpenEditing = !this.enforced && betaOpenEditing === true;
    // Open access: development_shared, or beta open editing.
    this.shared = this.policy === "development_shared" || this.betaOpenEditing;
    // Private: read only through membersOnlyWorkspace() (a frozen Set would still accept add()).
    const listed = new Set(membersOnly);
    Object.defineProperty(this, "membersOnlyIds", { value: Object.freeze({ has: (id) => listed.has(id), get size() { return listed.size; }, values: () => [...listed] }), enumerable: false });
    this.membersOnlyTokenIssuance = membersOnlyTokenIssuance;
    // The configured JARC_SUPER_ADMIN_* identity (config accounts.superAdmin), used only by metadataAdmin().
    const owner = superAdmin && typeof superAdmin.objectId === "string" && typeof superAdmin.tenantId === "string" ? Object.freeze({ tenantId: superAdmin.tenantId.toLowerCase(), objectId: superAdmin.objectId.toLowerCase() }) : null;
    Object.defineProperty(this, "superAdminIdentity", { value: owner, enumerable: false });
  }

  // ---- Workspace metadata privacy (see the header): who may see every listed workspace's name / ID in administrative views.
  metadataAdmin(actor) {
    if (!actor || actor.kind === "api_token_owner") return false;
    if (actor.isSystemAdmin) return true;
    if (actor.kind !== "entra") return false;
    if (this.accountMode !== "off" && isActiveSuperAdmin(actor.account)) return true;
    const owner = this.superAdminIdentity;
    return Boolean(owner && lowerText(actor.tenantId) === owner.tenantId && lowerText(actor.entraObjectId) === owner.objectId);
  }
  // The listed workspaces (lower-case hex IDs) whose metadata this actor may NOT see: a Set (read .size / .has). Nothing
  // listed: an empty one, with no read. Otherwise at most one memberships read (the actor's active memberships).
  async hiddenWorkspaceIds(actor) {
    if (this.membersOnlyIds.size === 0 || this.metadataAdmin(actor)) return NO_HIDDEN;
    const seen = new Set();
    if (actor?.userId && actor.kind !== "api_token_owner") {
      for (const m of await this.repos.memberships.listForUser(actor.userId)) {
        const id = lowerHex(m.workspaceId);
        if (id && this.membersOnlyIds.has(id) && m.status !== "invited" && this.effective(actor, m.role)) seen.add(id);
      }
    }
    return new Set(this.membersOnlyIds.values().filter((id) => !seen.has(id)));
  }
  // One workspace: true when its metadata may be shown to this actor (always for an unlisted one, without a read).
  async canSeeWorkspaceMetadata(actor, workspaceId) {
    const id = lowerHex(workspaceId);
    if (!id || !this.membersOnlyIds.has(id)) return true;
    return !(await this.hiddenWorkspaceIds(actor)).has(id);
  }

  // Whether this workspace is on JARC_MEMBERS_ONLY_WORKSPACE_IDS (configured; applies whatever the policy).
  membersOnlyWorkspace(workspaceId) { const id = lowerHex(workspaceId); return Boolean(id) && this.membersOnlyIds.has(id); }
  // Whether the list changes anything for this caller: shared access in effect, something listed, not a system admin.
  restrictsShared(actor) { return this.shared && this.membersOnlyIds.size > 0 && !actor?.isSystemAdmin; }
  // Shared access for this workspace: open access in effect and the workspace not listed.
  sharedIn(workspaceId) { return this.shared && !this.membersOnlyWorkspace(workspaceId); }
  // A listed workspace whose name carries the synthetic-validation marker (VALIDATION_PREFIX, Column plan 21: "ZZ-SYNTH-G4"):
  // never API-token issuable (create or rotate), whatever JARC_MEMBERS_ONLY_TOKEN_ISSUANCE says, and the marker can't be renamed
  // away while the workspace is listed (workspace-service update). Unlisted workspaces: never (behaviour outside the list unchanged).
  // workspace: the stored document; anything without a readable name fails CLOSED (treated as validation).
  validationWorkspace(workspace) {
    if (!workspace || !this.membersOnlyWorkspace(workspace._id)) return false;
    return typeof workspace.name !== "string" || hasValidationMarker(workspace.name);
  }

  // Open-access settings that are configured but not in effect because accounts are enforced.
  get overridden() {
    if (!this.enforced) return [];
    return [...(this.configured.policy === "development_shared" ? ["ACCESS_POLICY=development_shared"] : []), ...(this.configured.betaOpenEditing ? ["JARC_BETA_OPEN_EDITING=true"] : [])];
  }

  // The membership role the caller may actually use (enforced accounts: capped by their global role).
  effective(actor, role) { return this.enforced && actor.account ? capWorkspaceRole(actor.account, role) : role; }

  // A role the caller holds in every workspace without a membership (null: memberships decide).
  globalRole(actor) {
    if (actor.isSystemAdmin) return "SYSTEM_ADMIN";
    return this.shared ? "WORKSPACE_ADMIN" : null;
  }

  // The caller's role in a workspace, or null when they aren't an active member. membershipOnly ignores
  // development_shared (used for membership changes).
  async roleIn(actor, workspaceId, { membershipOnly = false } = {}) {
    if (actor.isSystemAdmin) return "SYSTEM_ADMIN";
    if (this.shared && !membershipOnly && !this.membersOnlyWorkspace(workspaceId)) return "WORKSPACE_ADMIN";
    const membership = await this.repos.memberships.findActive(workspaceId, actor.userId);
    return membership ? this.effective(actor, membership.role) : null;
  }

  async check(actor, workspaceId, minimum, what, options = {}) {
    const role = await this.roleIn(actor, workspaceId, options);
    // Under development_shared every workspace is visible, so a missing membership is "not allowed", not "not found" — except in
    // a members-only workspace, which a non-member must not be able to discover (404).
    if (!role && options.membershipOnly && this.sharedIn(workspaceId)) throw forbidden("Only this workspace's admins can manage its members.");
    if (!role) throw notFound(what);
    if (RANK[role] < RANK[minimum]) throw forbidden();
    return role;
  }

  async workspace(actor, workspaceId, minimum, options) {
    const workspace = await this.repos.workspaces.findById(workspaceId);
    if (!workspace) throw notFound("workspace");
    return { workspace, role: await this.check(actor, workspace._id, minimum, "workspace", options) };
  }

  // Creating and deleting workspaces: SYSTEM_ADMIN, or anyone under development_shared.
  canManageWorkspaces(actor) { return Boolean(actor.isSystemAdmin) || this.shared; }
  requireWorkspaceManager(actor) {
    if (!this.canManageWorkspaces(actor)) throw forbidden("Only JARC administrators can do this.");
  }
  deletableWorkspace(actor, workspaceId) { return this.workspace(actor, workspaceId, this.sharedIn(workspaceId) ? "WORKSPACE_ADMIN" : "SYSTEM_ADMIN"); }

  async board(actor, boardId, minimum) {
    const board = await this.repos.boards.findById(boardId);
    if (!board) throw notFound("board");
    return { board, role: await this.check(actor, board.workspaceId, minimum, "board") };
  }

  // A record's workspace is its BOARD's workspace (P4-0, F10). record.workspaceId is only a copy, which a board move running at
  // the same moment can leave behind, so it never decides access: a mismatch is data drift (counted, logged once per board)
  // and the record is returned with the board's workspace, so every later check and write (comments, mentions, moderation,
  // activity entries, responses) uses the board's too. A record whose board is gone does not exist.
  // Cost: one extra _id lookup with a two-field projection.
  async record(actor, recordId, minimum) {
    const record = await this.repos.records.findById(recordId);
    if (!record) throw notFound("record");
    const board = await this.boardWorkspace(record.boardId);
    if (!board?.workspaceId) throw notFound("record");
    const same = sameId(record.workspaceId, board.workspaceId);
    if (!same) this.noteDrift(board);
    const role = await this.check(actor, board.workspaceId, minimum, "record");
    return { record: same ? record : { ...record, workspaceId: board.workspaceId }, role };
  }

  // { _id, workspaceId } of a board (repositories without the projected read fall back to the whole board).
  boardWorkspace(boardId) {
    if (!boardId) return null;
    const boards = this.repos.boards;
    return typeof boards.workspaceOf === "function" ? boards.workspaceOf(boardId) : boards.findById(boardId);
  }

  noteDrift(board) {
    this.drift.count += 1;
    const key = String(board._id);
    if (this.drift.boards.has(key) || this.drift.boards.size >= 1000) return;
    this.drift.boards.add(key);
    this.logger?.warn?.(`[access] a record's workspace copy differs from its board's (board ${key}); access follows the board`);
  }

  requireSystemAdmin(actor) {
    if (!actor.isSystemAdmin) throw forbidden("Only JARC administrators can do this.");
  }

  // Workspace IDs the caller can see with their role (null: every workspace, with globalRole). With members-only workspaces under
  // shared access (restrictsShared): a Map of every UNLISTED workspace -> WORKSPACE_ADMIN plus the caller's real memberships in
  // listed ones (one workspaces read + one memberships read). A workspace created after the Map was built is unlisted and
  // visible: seesWorkspace() covers it for long-lived holders of the Map (live updates).
  // options.readPreference (optional): the live stream pins "primary" for its re-reads, BOTH reads (routes/events.js, plan 56 §12).
  async visibleRoles(actor, options = {}) {
    if (this.restrictsShared(actor)) {
      const [workspaces, memberships] = await Promise.all([this.repos.workspaces.list(options), this.repos.memberships.listForUser(actor.userId, options)]);
      const roles = new Map(workspaces.map((w) => lowerHex(w._id)).filter((id) => id && !this.membersOnlyIds.has(id)).map((id) => [id, "WORKSPACE_ADMIN"]));
      for (const m of memberships) {
        const id = lowerHex(m.workspaceId), role = this.effective(actor, m.role);
        if (id && role && this.membersOnlyIds.has(id)) roles.set(id, role);
      }
      return roles;
    }
    if (this.globalRole(actor)) return null;
    const memberships = await this.repos.memberships.listForUser(actor.userId, options);
    return new Map(memberships.map((m) => [m.workspaceId.toHexString(), this.effective(actor, m.role)]).filter(([, role]) => role));
  }

  // Whether a visibleRoles() result lets the caller see this workspace (null: every workspace). An id missing from the Map is
  // still visible under shared access when it isn't listed (a workspace created since the Map was read).
  seesWorkspace(roles, workspaceId) {
    if (roles === null) return true;
    const id = lowerHex(workspaceId);
    return Boolean(id) && (roles.has(id) || this.sharedIn(id));
  }

  static atLeast(role, minimum) { return Boolean(role) && RANK[role] >= RANK[minimum]; }

  // P4 shared authorization contract (auth/authz-context.js): one context per request. NOT AUTHORITATIVE in P4-0: the helpers
  // above decide every request; the context is proven equal to them (tests/authz-parity.test.js) and no route uses it yet.
  context(actor, options) { return new AuthzContext(this, actor, options); }
  // One-off checks through a throw-away context (lists and loops must share one context instead). can() takes a board ID and
  // loads the board itself; a board object is refused (TypeError), so a caller-built object never authorizes (plan 35 F1).
  can(actor, cap, boardId) { return this.context(actor).canBoard(cap, boardId); }
  require(actor, cap, boardOrId, options) { return this.context(actor).require(cap, boardOrId, options); }
}

module.exports = { Access, NO_HIDDEN, RANK, ACCESS_POLICIES, forbidden, VALIDATION_PREFIX, hasValidationMarker, normalizeMarkerName, MEMBERS_ONLY_ENFORCEMENT };
