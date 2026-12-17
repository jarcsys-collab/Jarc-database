// JARC API tokens: who may issue them, what they may reach, and whether one may be used right now.
//
// A token never carries authority of its own. It is a narrowing of its owner's CURRENT access: a chosen list of boards, from one
// workspace or several (see SCOPE below), read-only unless write was chosen (EXTERNAL WRITE ACCESS below). Every request checks the
// token and then the owner, so disabling or blocking the person, or removing their membership, stops the token on its very next use.
//
// Authority comes from the stored person (an active user of the configured tenant, not blocked) and their access to the token's
// workspace, worked out the same way as for the app's own workspace list (roleOf):
//   - a real workspace membership (Access with membershipOnly), capped by the account role when ACCOUNT_MANAGEMENT=enforced; or
//   - SHARED ORGANIZATIONAL ACCESS: while open access is in effect (ACCESS_POLICY=development_shared or JARC_BETA_OPEN_EDITING, and
//     accounts not enforced), every workspace is shared with every signed-in employee, so each of them has read access (VIEWER)
//     for tokens in every workspace, including boards other employees created or imported. This is exactly what their session
//     already reads. It is evaluated on every use and never stored: switching open access off (role_based, or enforced accounts)
//     leaves memberships deciding again, and a token whose owner has no membership stops on its next request.
// The JARC.Admin app role and the Super Admin account role add nothing here (they exist only in a session, which a token outlives).
//
// WHO MAY DO WHAT (owner decisions 2026-12-03, 03-OFFBOARDING-DESIGN.md §9). Three rights:
//   ELIGIBLE OWNER     the person who can sign in to JARC today (eligibleOwner/ownerRecord: an active user of the configured
//                      tenant, not blocked, signed in with Microsoft Entra; eligibility is not broadened). Enough to list, view,
//                      revoke and see the activity of their OWN keys, and for their existing keys to keep working.
//   mayCreateKeys      an eligible owner AND [an API administrator OR accountPermissions.mayCreateApiKeys(user) is true (Account
//                      Management: tracked, active, "May create API keys" granted by the Super Admin)]. Not injected = nobody but
//                      the API administrators. Needed for options, create and rotate (else 403 API_KEY_CREATION_NOT_PERMITTED,
//                      also through the API directly). Losing it never affects existing keys: they keep working and stay revocable.
//   mayAdministerKeys  the JARC API ADMINISTRATORS only: the Microsoft Entra object IDs in JARC_API_ADMIN_OIDS within this tenant,
//                      matched against the identity verified at sign-in (isAdmin). Every owner's keys: list, revoke anyone's, all
//                      activity. Open access, workspace roles and JARC.Admin never grant it; an empty list means nobody.
//
//   list              own keys; an API administrator: every owner's keys (never a digest or a secret). Each item says mine,
//                     scopes and access; the response says isKeyAdmin and canCreateKeys (listResponse).
//   options           mayCreateKeys: the workspaces and boards they could issue a key for (as below), canCreateKeys, isKeyAdmin,
//                     writeAvailable, writeReason, write { ratePerMinute, maxBodyBytes }
//   create or rotate  mayCreateKeys, for themselves only, with read access to the token's workspace (VIEWER or above, as
//                     above: every shared workspace, whoever created or imported its boards); rotate only your own keys (another
//                     person's key: 404, administrators included). A read-only key never reads more than its owner already can.
//   revoke            an eligible owner: their own keys (another person's key: 404); an API administrator: anyone's key. Whoever
//                     did it is recorded on the token and in the audit.
//   activity          an eligible owner: the audit entries of their own keys; an API administrator: every entry
//   use               read access to the token's workspace, right now (a read-only key is never more than a VIEWER can do). It
//                     doesn't depend on the owner being an API administrator.
//   view the key      (viewSecret; owner decision 2026-12-17) ONLY the key's own owner, while they are an eligible owner, and only
//                     for a key that has an encrypted copy (created or rotated while JARC_API_TOKEN_REVEAL_KEY is set) and is not
//                     revoked. Managing a key never grants the ability to use it: an API administrator keeps list, revoke and
//                     activity for everyone's keys but gets 403 API_KEY_OWNER_ONLY for another person's key (which they already
//                     see in their list); for everyone else another person's key stays 404. Every view is audited
//                     (token.secret_viewed: who, which key, when; never the value). See THE KEY'S ENCRYPTED COPY below.
// Anyone else (not an eligible owner) gets 403 FORBIDDEN. The API Explorer stays for API administrators (403 API_ADMIN_REQUIRED).
// MEMBERS-ONLY WORKSPACES (JARC_MEMBERS_ONLY_WORKSPACE_IDS, auth/access.js; owner decision, EM plan 53): shared organizational
// access never applies to a listed workspace, so only the owner's REAL membership there gives a token read access (use, list,
// describe, the external API). Issuing (create or rotate) for a listed workspace additionally follows
// JARC_MEMBERS_ONLY_TOKEN_ISSUANCE: off (default, G4) = nobody; workspace_admins = only an issuer whose own active
// membership there is WORKSPACE_ADMIN (account-capped). Viewer / Member memberships, shared access and JARC.Admin never issue.
// A non-member gets the same 404 as for a workspace that doesn't exist; listed workspaces they can't issue for are absent from
// the options. A token's reach is always the intersection of its scope ("read"), its boards and workspaces, the owner's CURRENT
// access (membership, account) and these restrictions, evaluated on every request: removing the membership or the account stops
// it on its next use. Expiry, revocation, audit and rate limits are unchanged; Fabric tokens (below) are unaffected.
// The boards are always chosen explicitly and checked against the workspace: a token never grows to cover a board created after
// it, and seeing a board in the app doesn't add it to an existing token.
const { ObjectId } = require("mongodb");
const { ApiError } = require("../middleware/errors");
const { Access } = require("../auth/access");
const { accountOf } = require("../auth/accounts");
const { allowOnly, parseId, requireBody, text, fail } = require("../validation/common");
const { generateToken, digestOf, publicIdOf, sameDigest, displayPrefix, keyIdOf } = require("../auth/api-token");
const { sealToken, openToken, SEALED_FIELD } = require("../auth/api-token-seal");
const { hex, iso } = require("../api/serialize");
const { FABRIC_PRODUCT, VIEW_ACTION, VIEW_REFUSED_ACTION } = require("../repositories/mongo/api-token-repository");
const { TOKEN_WRITE_SCOPE } = require("../auth/capabilities");

// The read-only scope list (every key issued before write access, and every new key unless write is chosen).
const SCOPES = Object.freeze(["read"]);

// ---- EXTERNAL WRITE ACCESS (design contract 02-WRITE-API-DESIGN.md §1, §3)
// A board key has exactly one of two scope lists: ["read"] (read only) or ["read", "records.write"] (read and write records).
// "records.write" alone, any other string, a different order or a repeat is refused (400). Existing keys are never upgraded and
// rotation copies the scopes exactly. Fabric keys never carry records.write (their own scopes only).
// ISSUING records.write (create, and rotating a write key): the flag JARC_FEATURE_API_WRITE is on (else 403 WRITE_DISABLED), the
// issuer is an eligible owner issuing for themselves, the issuer has write on EVERY chosen board now: the same check the session's
// record-create route makes (access.board(actor, boardId, "MEMBER") and not a read-only synchronized board), made for the issuer
// as their key will act (never as a system administrator: a key never is one), else 403 WRITE_NOT_PERMITTED. Rotation re-checks
// all of this: refused, never silently downgraded. MO1 (JARC_MEMBERS_ONLY_TOKEN_ISSUANCE) and the ZZ-SYNTH prohibition apply
// first, exactly as for read keys.
// USING it (authorizeWrite, on every write request), in this order: the key (scope, not revoked, not expired, flag, board in the
// key) → the owner is an eligible JARC user now (ownerRecord: users.status active, this tenant, not blocked in Account
// Management; Employee Management suspend/revoke set users.status) → the owner's CURRENT write permission on the board
// (validation workspaces closed, members-only rules, access.board MEMBER for the owner, board writable).
// No Microsoft Graph account-status check in this release (owner decision 2026-12-03). Reads (authorize) are unchanged.
const WRITE_SCOPE = TOKEN_WRITE_SCOPE;
const READ_WRITE_SCOPES = Object.freeze(["read", WRITE_SCOPE]);
const WRITE_OPERATIONS = Object.freeze(["record.create", "record.edit", "record.archive"]);
// The role an issuer and a key's owner need on a board to write records there (the session's record-create minimum).
const WRITER_ROLE = "MEMBER";
const WRITE_DEFAULTS = Object.freeze({ enabled: false, ratePerMinute: 30, maxBodyBytes: 32 * 1024, boardIds: null });
// Key rotation: re-hashing waits this long after configure() (server start), so the instance a deploy replaces, which may know
// only the old key, has stopped before any stored digest moves to the new key (it would answer 401 for that token meanwhile).
const REHASH_SETTLE_MS = 10 * 60 * 1000;
// JARC_FEATURE_API_WRITE=restricted (config/index.js loadApiWriteConfig): writes only on the listed boards, for everyone.
const boardNotAllowed = (details) => new ApiError(403, "WRITE_BOARD_NOT_ALLOWED", "Writes through the API are limited to specific boards right now, and this board isn't one of them.", details);
// write.boardIds → null (every board) or { objectIds: Set<hex>, publicIds: Set<number> }; anything malformed is refused.
function writeBoardsOf(write) {
  const list = write?.boardIds;
  if (list === null || list === undefined) return null;
  const okIds = Array.isArray(list.objectIds) && list.objectIds.every((id) => typeof id === "string" && /^[0-9a-f]{24}$/.test(id));
  const okNumbers = Array.isArray(list.publicIds) && list.publicIds.every((n) => Number.isSafeInteger(n) && n >= 0);
  if (!okIds || !okNumbers || list.objectIds.length + list.publicIds.length === 0) throw new Error("API tokens: write.boardIds must be config.apiTokens.write.boardIds.");
  return Object.freeze({ objectIds: new Set(list.objectIds), publicIds: new Set(list.publicIds) });
}
// "read" | "read_write": what a key's scopes allow, as the lists, details and /external/me show it.
const accessOf = (scopes) => (Array.isArray(scopes) && scopes.includes(WRITE_SCOPE) ? "read_write" : "read");
const isWriteKey = (doc) => Boolean(doc && doc.product !== FABRIC_PRODUCT && Array.isArray(doc.scopes) && doc.scopes.includes("read") && doc.scopes.includes(WRITE_SCOPE));
// The scopes a create request asks for (a copy), or a 400.
function parseBoardScopes(scopes) {
  const same = (list) => Array.isArray(scopes) && scopes.length === list.length && list.every((s, i) => scopes[i] === s);
  if (same(SCOPES)) return [...SCOPES];
  if (same(READ_WRITE_SCOPES)) return [...READ_WRITE_SCOPES];
  return fail('scopes must be ["read"] (read-only) or ["read", "records.write"] (read and write records).');
}
// The least real membership that may issue a read-only token.
const ISSUER_ROLE = "VIEWER";
// maxLifetimeYears: a token expires at most 5 CALENDAR years after it is created (latestExpiry). Every token expires: there is no
// non-expiring token, and an existing token's expiry is never changed.
const LIMITS = Object.freeze({ boardsPerToken: 100, activePerOwner: 25, maxLifetimeYears: 5, maxGraceHours: 168, defaultGraceHours: 24 });

// The same moment `years` calendar years later, in UTC. A day that doesn't exist that year (29 February) becomes the last day of the
// month (28 February), so the limit never moves into the next month.
function addUtcYears(date, years) {
  const y = date.getUTCFullYear() + years, m = date.getUTCMonth();
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(date.getUTCDate(), lastDay), date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds(), date.getUTCMilliseconds()));
}
const latestExpiry = (createdAt) => addUtcYears(createdAt, LIMITS.maxLifetimeYears);
const ISO_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const USE_RECORD_INTERVAL_MS = 60 * 1000;
const AUDIT_THROTTLE_MS = 10 * 60 * 1000;
// API Activity: views of one key by one person within this time are one row; at most this many such rows (activityEntries).
const VIEW_GROUP_MS = 60 * 60 * 1000, VIEW_ROWS = 50;

// SCOPE, stored on the token document (additive and backward compatible):
//   one workspace      { workspaceId, boardIds }                       every token issued before multi-workspace scopes, and every
//                                                                      new token whose boards are all in one workspace (unchanged)
//   several workspaces { workspaceId, workspaceIds, boardIds, scopeVersion: 2 }
//                      workspaceIds lists every workspace of the chosen boards, in the order chosen; workspaceId is the first of
//                      them, so code that knows only workspaceId (an older deployment) reaches at most that workspace's boards:
//                      always less than the token was issued for, never more.
// The boards are the authority: a token reads a board only when the board is in boardIds AND is now in one of the token's
// workspaces AND the owner can read that workspace right now. Workspaces come from the stored boards, never from the request.
const workspacesOf = (doc) => (Array.isArray(doc.workspaceIds) && doc.workspaceIds.length ? doc.workspaceIds : [doc.workspaceId]).filter(Boolean);
const scopeFields = (workspaceIds) => (workspaceIds.length > 1 ? { workspaceId: workspaceIds[0], workspaceIds, scopeVersion: 2 } : { workspaceId: workspaceIds[0] });
// The workspaces of these boards, each once, in the order the boards were given.
const workspacesIn = (boardIds, boards) => {
  const where = new Map(boards.map((b) => [hex(b._id), b.workspaceId])), seen = new Map();
  for (const id of boardIds) { const w = where.get(hex(id)); if (w && !seen.has(hex(w))) seen.set(hex(w), w); }
  return [...seen.values()];
};

// MEMBERS-ONLY WORKSPACES IN THE ADMINISTRATOR VIEWS (review EM 54 I-1; owner decision 2026-12-01, EM plan 53 §12.6): list,
// revoke and activity show a listed workspace, its ID and its boards only to a VIEWER who may see its metadata
// (access.hiddenWorkspaceIds: the Super Admin, a JARC administrator, or a real member). For anyone else such a workspace and its
// boards are LEFT OUT entirely (no placeholder, not counted); a key whose every workspace is hidden is not listed, its activity
// is not shown and revoking it answers 404 like an unknown key (oversight of those keys: the Super Admin, JARC administrators and
// the workspace's members; Employee Management Revoke still ends all of a person's keys). Unlisted workspaces are unchanged, and
// nothing extra is read while no workspace is listed.

const invalidToken = () => new ApiError(401, "INVALID_TOKEN", "This API token isn't valid.");
const conflict = (code, message) => new ApiError(409, code, message);

class ApiTokenService {
  constructor({ repos, connection, logger }) {
    this.repos = repos; this.connection = connection; this.logger = logger; this.key = null; this.access = null; this.tenantId = null;
    this.uses = new Map(); this.audited = new Map(); this.write = WRITE_DEFAULTS; this.writeBoards = null; this.accountPermissions = null;
  }

  // Attached when the routes are mounted, like Account Management: the access rules and the key come from the app's settings.
  // write: config.apiTokens.write ({ enabled, ratePerMinute, maxBodyBytes, boardIds }); omitted = write off. boardIds: null (every
  // board) or { objectIds, publicIds } (JARC_FEATURE_API_WRITE=restricted), used only while enabled.
  // accountPermissions: { mayCreateApiKeys(user) → boolean } (auth/accounts.js mayCreateApiKeys(user, mode) bound to the configured
  // account mode: staged/enforced, users.status active, account active, account.apiKeys true); omitted = nobody but the API
  // administrators may create keys.
  // previousKey: JARC_API_TOKEN_KEY_PREVIOUS (key rotation, see verify); null = only the current key (behaviour of a03345c).
  // rehashSettleMs: see REHASH_SETTLE_MS (tests pass 0).
  // revealKey: JARC_API_TOKEN_REVEAL_KEY (THE KEY'S ENCRYPTED COPY, below); null = nothing is sealed and nothing can be viewed
  // (exactly the behaviour before it existed). previousRevealKey: JARC_API_TOKEN_REVEAL_KEY_PREVIOUS (opens copies sealed with
  // the key being retired; never seals). Neither may equal a digest key (key, previousKey): refused here as in the configuration.
  configure({ key, previousKey = null, revealKey = null, previousRevealKey = null, access, tenantId, adminObjectIds = [], maxActive = LIMITS.activePerOwner, write = null, accountPermissions = null, rehashSettleMs = REHASH_SETTLE_MS }) {
    this.rehashAfter = Date.now() + rehashSettleMs;
    if (write !== null && (typeof write !== "object" || typeof write.enabled !== "boolean")) throw new Error("API tokens: write must be config.apiTokens.write.");
    if (accountPermissions !== null && typeof accountPermissions?.mayCreateApiKeys !== "function") throw new Error("API tokens: accountPermissions must offer mayCreateApiKeys(user).");
    this.write = Object.freeze({ ...WRITE_DEFAULTS, ...(write || {}) });
    // Only while write is on: a list with write off is inert (as configuration makes it).
    this.writeBoards = this.write.enabled ? writeBoardsOf(this.write) : null;
    this.accountPermissions = accountPermissions;
    if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error("API tokens need a 32-byte key.");
    if (!(access instanceof Access)) throw new Error("API tokens need the access rules.");
    if (!Array.isArray(adminObjectIds) || adminObjectIds.some((id) => typeof id !== "string")) throw new Error("API tokens need the administrators' object IDs as a list.");
    if (previousKey !== null && (!Buffer.isBuffer(previousKey) || previousKey.length !== 32 || previousKey.equals(key))) throw new Error("API tokens: the previous key must be a different 32-byte key.");
    Object.defineProperty(this, "key", { value: key, enumerable: false, writable: true });
    Object.defineProperty(this, "previousKey", { value: previousKey, enumerable: false, writable: true });
    const is32 = (k) => Buffer.isBuffer(k) && k.length === 32;
    const digestKeys = [key, previousKey].filter(Boolean);
    if (revealKey !== null && (!is32(revealKey) || digestKeys.some((k) => k.equals(revealKey)))) throw new Error("API tokens: the reveal key must be a 32-byte key of its own, different from the token key.");
    if (previousRevealKey !== null && (revealKey === null || !is32(previousRevealKey) || previousRevealKey.equals(revealKey) || digestKeys.some((k) => k.equals(previousRevealKey)))) throw new Error("API tokens: the previous reveal key needs a reveal key and must be a different 32-byte key of its own.");
    Object.defineProperty(this, "revealKey", { value: revealKey, enumerable: false, writable: true });
    Object.defineProperty(this, "previousRevealKey", { value: previousRevealKey, enumerable: false, writable: true });
    this.access = access; this.tenantId = tenantId; this.maxActive = maxActive;
    this.adminObjectIds = Object.freeze([...new Set(adminObjectIds.map((id) => id.toLowerCase()))]);
    return this;
  }

  // ---- The JARC API administrators
  // A signed-in Microsoft Entra session whose verified tenant is JARC's and whose object ID is listed. Taken only from the session
  // (auth/session.js checks it against the stored user on every request), never from anything the browser sends.
  isAdmin(sessionActor) {
    const lower = (v) => (typeof v === "string" ? v.toLowerCase() : null);
    const tid = lower(sessionActor?.tenantId), oid = lower(sessionActor?.entraObjectId);
    return Boolean(sessionActor?.kind === "entra" && this.tenantId && tid && oid && tid === lower(this.tenantId) && (this.adminObjectIds || []).includes(oid));
  }
  requireAdmin(sessionActor) {
    if (!this.isAdmin(sessionActor)) throw new ApiError(403, "API_ADMIN_REQUIRED", "Only JARC API administrators can manage API tokens.");
  }
  // mayAdministerKeys: every owner's keys (list, revoke anyone's, all activity). The API administrators only, and only ever asked
  // after the person passed eligibleOwner (requireOwner / requireCreator / requireKeyAdmin): no administrator bypasses JARC
  // suspension, Account Management blocking or the tenant check.
  mayAdministerKeys(sessionActor) { return this.isAdmin(sessionActor); }
  // The API Explorer: an eligible owner who is an API administrator.
  async requireKeyAdmin(sessionActor) {
    const owner = await this.requireOwner(sessionActor);
    this.requireAdmin(sessionActor);
    return owner;
  }

  // ---- Key OWNERS (03-OFFBOARDING-DESIGN.md §9)
  // An ELIGIBLE OWNER: a signed-in Microsoft Entra session whose stored person may hold keys now (ownerRecord: active, this tenant,
  // not blocked). → { actor, user } or null. Eligibility is exactly the existing one: never broadened.
  async eligibleOwner(sessionActor) {
    if (sessionActor?.kind !== "entra" || !sessionActor.userId) return null;
    const owner = await this.ownerRecord(sessionActor.userId);
    if (!owner) return null;
    const { user, account } = owner;
    return { user, actor: Object.freeze({ userId: user._id, kind: "api_token_owner", isSystemAdmin: false, account, displayName: user.displayName || user.email || null }) };
  }
  async requireOwner(sessionActor) {
    const owner = await this.eligibleOwner(sessionActor);
    if (!owner) throw new ApiError(403, "FORBIDDEN", "Your JARC account can't use API keys.");
    return owner;
  }
  // mayCreateKeys: an eligible owner AND [an API administrator OR accountPermissions.mayCreateApiKeys(user) — Account Management
  // tracking, account active, "May create API keys" granted by the Super Admin]. Needed to create, rotate and see the options;
  // never needed to use, list, view or revoke one's own existing keys.
  async creatorPermission(sessionActor, owner) {
    if (!owner) return false;
    if (this.isAdmin(sessionActor)) return true;
    try { return this.accountPermissions?.mayCreateApiKeys(owner.user) === true; } catch { return false; }
  }
  async mayCreateKeys(sessionActor) { return this.creatorPermission(sessionActor, await this.eligibleOwner(sessionActor)); }
  async requireCreator(sessionActor) {
    const owner = await this.eligibleOwner(sessionActor);
    if (!await this.creatorPermission(sessionActor, owner)) throw new ApiError(403, "API_KEY_CREATION_NOT_PERMITTED", "Your JARC account isn't allowed to create API keys. Ask a JARC administrator.");
    return owner;
  }

  // The listed (members-only) workspaces among these IDs whose metadata this signed-in viewer may not see (Access
  // hiddenWorkspaceIds, the one central rule): a Set of hex IDs. Empty, with no read, when none of them is listed.
  async hiddenFrom(sessionActor, workspaceIds) {
    const listed = [...new Set(workspaceIds.filter(Boolean).map((w) => hex(w)))].filter((id) => this.access.membersOnlyWorkspace(id));
    if (!listed.length) return new Set();
    const hidden = await this.access.hiddenWorkspaceIds(sessionActor || null);
    return new Set(listed.filter((id) => hidden.has(id)));
  }
  // Whether this viewer can't see every listed workspace (any at all): statuses then never claim "no access" (describe).
  async restrictedViewer(sessionActor) { return this.access.membersOnlyIds?.size > 0 && (await this.access.hiddenWorkspaceIds(sessionActor || null)).size > 0; }
  // Whether a key is entirely in hidden workspaces (then it isn't shown to this viewer at all).
  static allHidden(doc, hidden) { const spaces = workspacesOf(doc); return Boolean(hidden?.size && spaces.length && spaces.every((w) => hidden.has(hex(w)))); }
  // The same for a scopeContext(): the tokens' workspaces and the workspaces their boards are in now.
  hiddenIn(sessionActor, docs, ctx) {
    return this.hiddenFrom(sessionActor, [...docs.flatMap((d) => workspacesOf(d)), ...[...ctx.boards.values()].map((b) => b.workspaceId)]);
  }

  // ---- Authority
  // The stored person as an actor, or null when they may not hold or use tokens. Never takes anything from a session.
  async ownerActor(userId) {
    const owner = await this.ownerRecord(userId);
    if (!owner) return null;
    const { user, account } = owner;
    return Object.freeze({ userId: user._id, kind: "api_token_owner", isSystemAdmin: false, account, displayName: user.displayName || user.email || null });
  }
  // The stored person and their account, when they may hold or use tokens at all (active, this tenant, not blocked), or null.
  async ownerRecord(userId) {
    const user = await this.repos.users.findById(userId);
    if (!user || user.status !== "active" || user.tenantId !== this.tenantId) return null;
    const account = this.access.accountMode === "off" ? null : accountOf(user);
    if (account && !account.legacy && account.status === "blocked") return null;
    return { user, account };
  }
  // A real membership role, or VIEWER through shared organizational access (open access in effect), or null.
  async roleOf(actor, workspaceId) { return (await this.access.roleIn(actor, workspaceId, { membershipOnly: true })) || (this.access.membersOnlyWorkspace(workspaceId) ? null : this.sharedRole()); }
  sharedRole() { return this.access.shared ? ISSUER_ROLE : null; }
  // Members-only workspaces: null when issuing here is allowed (unlisted workspace, or the issuance rule says yes for this real
  // membership role), else "hidden" (no membership: answer as if it didn't exist), "validation" or "forbidden".
  // workspace: the stored workspace document (its name carries the validation marker, Access.validationWorkspace). Missing for
  // a listed workspace: refused (fail closed); every caller passes it. Issuance is decided here only: using an existing token
  // never consults it (use = scope ∩ boards ∩ the owner's CURRENT real access, evaluated per request).
  issuanceRefusal(workspaceId, realRole, workspace) {
    if (!this.access.membersOnlyWorkspace(workspaceId)) return null;
    if (!realRole) return "hidden";
    // The G4 validation workspace (synthetic, members-only): never issuable, even with workspace_admins (owner decision A).
    if (!workspace || this.access.validationWorkspace(workspace)) return "validation";
    if (this.access.membersOnlyTokenIssuance === "workspace_admins" && realRole === "WORKSPACE_ADMIN") return null;
    return "forbidden";
  }
  issuanceMessage(refusal) {
    if (refusal === "validation") return "API tokens can't be created or rotated for this validation workspace.";
    return this.access.membersOnlyTokenIssuance === "workspace_admins" ? "Only this workspace's own Workspace admins can create or rotate its API tokens." : "API tokens can't be created or rotated for this workspace.";
  }

  // The right to create or rotate a token here. Someone who can't see the workspace at all can't tell whether it exists,
  // unless it's named by a token of their own (ownToken).
  async requireIssuer(sessionActor, workspaceId, { ownToken = false } = {}) {
    const { actor } = await this.requireCreator(sessionActor);
    const real = await this.access.roleIn(actor, workspaceId, { membershipOnly: true });
    const role = real || (this.access.membersOnlyWorkspace(workspaceId) ? null : this.sharedRole());
    if (!role && !ownToken && !await this.access.roleIn(sessionActor, workspaceId)) throw new ApiError(404, "NOT_FOUND", "This workspace doesn't exist or you don't have access to it.");
    if (!Access.atLeast(role, ISSUER_ROLE)) throw new ApiError(403, "FORBIDDEN", "Only someone with access to this workspace can create or rotate its API tokens: you need your own workspace membership.");
    if (this.access.membersOnlyWorkspace(workspaceId)) {
      const refusal = this.issuanceRefusal(workspaceId, real, await this.repos.workspaces.findById(workspaceId));
      if (refusal) throw new ApiError(403, "MEMBERS_ONLY_TOKENS", this.issuanceMessage(refusal));
    }
    return actor;
  }

  // ---- Managing tokens (a signed-in session; CSRF is checked by the session middleware)
  // What this person could issue a token for: the workspaces they have read access to (their memberships, or every workspace
  // while shared organizational access is in effect), and those workspaces' current boards, read afresh on every call.
  // Response (names pinned for the UI): { workspaces, limits, canCreateKeys, isKeyAdmin, writeAvailable, writeReason, write }.
  //   canCreateKeys  always true here (anyone else gets 403 API_KEY_CREATION_NOT_PERMITTED); isKeyAdmin  mayAdministerKeys
  //   writeAvailable JARC_FEATURE_API_WRITE on AND canCreateKeys
  //   writeReason    null, or "WRITE_DISABLED"; write { ratePerMinute, maxBodyBytes }
  async options(sessionActor) {
    const { actor } = await this.requireCreator(sessionActor);
    const roles = new Map((await this.repos.memberships.listForUser(actor.userId)).map((m) => [m.workspaceId.toHexString(), this.access.effective(actor, m.role)]));
    const all = (await this.repos.workspaces.list()).filter((w) => {
      const id = w._id.toHexString(), real = roles.get(id) || null;
      if (this.access.membersOnlyWorkspace(id)) return Access.atLeast(real, ISSUER_ROLE) && !this.issuanceRefusal(id, real, w);
      return Access.atLeast(real || this.sharedRole(), ISSUER_ROLE);
    });
    // Only each board's ID, name and archived flag: the columns and views of every board aren't read for a list to choose from.
    // While write is available each board also says whether this person could give a key write on it now (canWrite: the issuance
    // check, from their workspace role as a key would act and whether the board is a read-only synchronized one). Nothing extra is
    // read while write is unavailable.
    // Restricted writes (JARC_FEATURE_API_WRITE=restricted): writeBoardsRestricted: true is added, and canWrite is false on every
    // board outside JARC_API_WRITE_BOARD_IDS. Nothing else about the list is sent: only boards this person can already see in this
    // answer show whether they are writable, and the list itself (and its size) never leaves the server.
    const writeReason = this.writeUnavailableReason(true);
    const writeAvailable = !writeReason;
    const restricted = writeAvailable && Boolean(this.writeBoards);
    const writerIn = writeAvailable ? new Map(await Promise.all(all.map(async (w) => [hex(w._id), Access.atLeast(await this.access.roleIn(actor, w._id), WRITER_ROLE)]))) : null;
    const index = writeAvailable && [...writerIn.values()].some(Boolean) ? await this.repos.boards.listForAccessIndex() : null;
    const readOnly = index ? new Set(index.filter((b) => b.source?.readOnly).map((b) => hex(b._id))) : null;
    const listed = restricted && index ? new Set(index.filter((b) => this.writeBoards.objectIds.has(hex(b._id)) || this.writeBoards.publicIds.has(b.publicId)).map((b) => hex(b._id))) : null;
    const writable = (w, b) => Boolean(writerIn.get(hex(w._id)) && !readOnly?.has(hex(b._id)) && (!restricted || listed?.has(hex(b._id))));
    const workspaces = await Promise.all(all.map(async (w) => ({ id: hex(w._id), name: w.name, archived: Boolean(w.archived), boards: (await this.repos.boards.listSummariesByWorkspace(w._id)).map((b) => ({ id: hex(b._id), name: b.name, archived: Boolean(b.archived), ...(writeAvailable ? { canWrite: writable(w, b) } : {}) })) })));
    // limits stays exactly as before.
    return { workspaces, limits: { boardsPerToken: LIMITS.boardsPerToken, maxLifetimeYears: LIMITS.maxLifetimeYears }, canCreateKeys: true, isKeyAdmin: this.mayAdministerKeys(sessionActor), writeAvailable, writeReason, ...(restricted ? { writeBoardsRestricted: true } : {}), write: { ratePerMinute: this.write.ratePerMinute, maxBodyBytes: this.write.maxBodyBytes } };
  }
  // Why this person can't issue write keys right now, or null: writeAvailable = JARC_FEATURE_API_WRITE on && canCreateKeys.
  writeUnavailableReason(canCreateKeys) {
    if (!this.write.enabled) return "WRITE_DISABLED";
    if (!canCreateKeys) return "API_KEY_CREATION_NOT_PERMITTED";
    return null;
  }

  // ---- Restricted writes (JARC_FEATURE_API_WRITE=restricted)
  // The given boards (IDs) that are NOT in JARC_API_WRITE_BOARD_IDS, as hex; [] while writes are on for every board. A board
  // matches by its _id or by its number (publicId, read now); a board that doesn't exist matches nothing. boardIds: ObjectIds.
  async boardsOutsideWriteList(boardIds) {
    const allowed = this.writeBoards;
    if (!allowed) return [];
    const pending = boardIds.filter((id) => !allowed.objectIds.has(hex(id)));
    if (!pending.length || !allowed.publicIds.size) return pending.map(hex);
    const numbers = new Map((await this.repos.boards.findManyByIds(pending, { _id: 1, publicId: 1 })).map((b) => [hex(b._id), b.publicId]));
    return pending.map(hex).filter((id) => !allowed.publicIds.has(numbers.get(id)));
  }
  // 403 WRITE_BOARD_NOT_ALLOWED unless writes may land on this board: the board a write actually targets, re-read at the write
  // point (services/record-writes.js update → afterLinks). Nothing is read and nothing refused while writes aren't restricted.
  async requireWriteBoard(board) {
    if (!this.writeBoards) return;
    if (!(board?._id instanceof ObjectId) || (await this.boardsOutsideWriteList([board._id])).length) throw boardNotAllowed();
  }

  // ---- Write access at issuance (create, rotate)
  // The chosen boards (IDs) on which this person, acting as their key would (actor from ownerActor: never a system administrator),
  // may NOT write records now: access.board(actor, id, "MEMBER") refuses, or the board is a read-only synchronized board. The
  // same check as the session's record-create route. [] when every board is writable.
  async boardsWithoutWrite(actor, boardIds) {
    const refused = await Promise.all(boardIds.map(async (id) => {
      try { const { board } = await this.access.board(actor, id, "MEMBER"); return board?.source?.readOnly ? hex(id) : null; }
      catch (error) { if (error instanceof ApiError && (error.status === 403 || error.status === 404)) return hex(id); throw error; }
    }));
    return refused.filter(Boolean);
  }
  // 403 unless records.write may be issued on these boards now: the flag is on and the issuer (an eligible owner allowed to create
  // keys, checked by the caller) can write on every board.
  async requireWriteIssuance(actor, boardIds) {
    if (!this.write.enabled) throw new ApiError(403, "WRITE_DISABLED", "Write access for API keys is turned off in JARC. Create a read-only key instead.");
    // Restricted writes: every chosen board must be a listed one (the IDs echoed are the issuer's own choice).
    const outside = await this.boardsOutsideWriteList(boardIds);
    if (outside.length) throw boardNotAllowed({ boardIds: outside });
    const refused = await this.boardsWithoutWrite(actor, boardIds);
    if (refused.length) throw new ApiError(403, "WRITE_NOT_PERMITTED", "You can give a key write access only to boards where you can add and edit records yourself (Member or above, not a read-only synchronized board). Remove those boards or create a read-only key.", { boardIds: refused });
  }

  // An ISO 8601 date and time with its offset (as toISOString() writes it), on a calendar date that exists: JavaScript would
  // otherwise read 30 February as 2 March. Compared as an instant, so the offset it was written in doesn't matter.
  parseExpiry(value, now) {
    const parts = typeof value === "string" ? ISO_DATE_TIME.exec(value) : null;
    const at = parts ? new Date(value) : null;
    const [, y, m, d] = parts || [];
    const real = parts && new Date(Date.UTC(Number(y), Number(m) - 1, Number(d))).getUTCDate() === Number(d) && Number(m) >= 1 && Number(m) <= 12;
    if (!at || !real || Number.isNaN(at.getTime())) fail("expiresAt must be a date and time, such as 2030-06-30T15:59:59.000Z.");
    if (at.getTime() <= now.getTime() + 60 * 1000) fail("The expiry date must be in the future.");
    if (at.getTime() > latestExpiry(now).getTime()) fail(`A token can last at most ${LIMITS.maxLifetimeYears} years: choose an expiry no later than ${latestExpiry(now).toISOString()}.`);
    return at;
  }

  // { name, description?, boardIds, scopes: ["read"], expiresAt } and, from clients that choose one workspace, workspaceId.
  // With workspaceId every board must be in that workspace (as before). Without it the boards may come from several
  // workspaces: each board is looked up in the database, its workspace is the one it is stored in, and this person must
  // be able to issue tokens in every one of them. A board ID that doesn't exist, or that they can't reach, refuses the whole
  // request, and naming a board twice is refused too, so the token holds exactly the boards that were reviewed.
  // Only for someone who mayCreateKeys (403 API_KEY_CREATION_NOT_PERMITTED first, before the body is read); always for themselves.
  async create(sessionActor, raw) {
    await this.requireCreator(sessionActor);
    const body = requireBody(raw);
    allowOnly(body, ["name", "description", "workspaceId", "boardIds", "scopes", "expiresAt"], "the token");
    const name = text(body.name, "name", { max: 100, required: true });
    const description = body.description === undefined || body.description === null ? "" : text(body.description, "description", { max: 500 });
    const workspaceId = body.workspaceId === undefined ? null : parseId(body.workspaceId, "workspaceId");
    if (!Array.isArray(body.boardIds) || !body.boardIds.length || body.boardIds.length > LIMITS.boardsPerToken) fail(`boardIds must list 1 to ${LIMITS.boardsPerToken} boards.`);
    const boardIds = body.boardIds.map((id) => parseId(id, "boardIds"));
    if (new Set(boardIds.map(hex)).size !== boardIds.length) fail("boardIds lists the same board more than once.");
    const scopes = parseBoardScopes(body.scopes);
    const writing = scopes.includes(WRITE_SCOPE);
    // Write keys: refused at once while the flag is off (before anything is read).
    if (writing && !this.write.enabled) throw new ApiError(403, "WRITE_DISABLED", "Write access for API keys is turned off in JARC. Create a read-only key instead.");
    const now = new Date();
    const expiresAt = this.parseExpiry(body.expiresAt, now);
    const { actor, workspaceIds, boards } = workspaceId ? await this.oneWorkspaceScope(sessionActor, workspaceId, boardIds) : await this.boardScope(sessionActor, boardIds);
    if (writing) await this.requireWriteIssuance(actor, boards);
    if (await this.repos.apiTokens.countActive(actor.userId, now) >= this.maxActive) throw conflict("TOKEN_LIMIT_REACHED", `You can have ${this.maxActive} active tokens. Revoke one you no longer need.`);
    // sealed: the encrypted copy ({} while no reveal key is set). It is only ever part of what is INSERTED: `doc`, which is
    // described and returned below, never carries it.
    const { doc, token, sealed } = this.newDocument({ name, description, ownerUserId: actor.userId, workspaceIds, boardIds: boards, expiresAt, now, scopes });
    await this.connection.withTransaction(async (session) => {
      await this.repos.apiTokens.insert({ ...doc, ...sealed }, { session });
      // scopes and access: what was issued (a write key is visible in API Activity as such).
      await this.repos.apiTokens.appendAudit({ action: "token.created", tokenId: doc._id, ownerUserId: actor.userId, actorUserId: actor.userId, actorName: actor.displayName, workspaceId: doc.workspaceId, workspaceIds: doc.workspaceIds, scopes: [...doc.scopes], access: accessOf(doc.scopes), at: now }, { session });
    });
    return { token: await this.describe(doc, actor), secret: token };
  }

  // One workspace named by the client (the original request shape): every board must be in it.
  async oneWorkspaceScope(sessionActor, workspaceId, boardIds) {
    const actor = await this.requireIssuer(sessionActor, workspaceId);
    const workspace = await this.repos.workspaces.findById(workspaceId);
    if (!workspace) throw new ApiError(404, "NOT_FOUND", "This workspace doesn't exist or you don't have access to it.");
    const boards = await this.repos.boards.findManyInWorkspace(workspaceId, boardIds);
    if (boards.length !== boardIds.length) fail("A selected board isn't a board of this workspace.");
    return { actor, workspaceIds: [workspaceId], boards: boardIds };
  }

  // Boards from anywhere: their workspaces are read from the database. Any board that doesn't exist, or whose workspace this
  // person can't issue tokens for, gets the same answer, so a guessed ID tells them nothing.
  async boardScope(sessionActor, boardIds) {
    const { actor } = await this.requireCreator(sessionActor);
    const boards = await this.repos.boards.findSummariesByIds(boardIds);
    const unreachable = () => fail("A selected board doesn't exist or you can't create tokens for it. Refresh the list and choose again.");
    if (boards.length !== boardIds.length) unreachable();
    const workspaceIds = workspacesIn(boardIds, boards);
    const found = await Promise.all(workspaceIds.map(async (id) => [await this.repos.workspaces.findById(id), await this.roleOf(actor, id), this.access.membersOnlyWorkspace(id) ? await this.access.roleIn(actor, id, { membershipOnly: true }) : null, id]));
    if (found.some(([workspace, role, real, id]) => !workspace || !Access.atLeast(role, ISSUER_ROLE) || this.issuanceRefusal(id, real, workspace))) unreachable();
    return { actor, workspaceIds, boards: boardIds };
  }

  // scopes: ["read"] (default) or ["read", "records.write"], already validated (create) or copied exactly (rotate).
  newDocument({ name, description = "", ownerUserId, workspaceIds, boardIds, expiresAt, now, rotatedFromId = null, scopes = SCOPES }) {
    const { publicId, token, digest } = generateToken(this.key);
    const _id = new ObjectId();
    return { token, doc: { _id, publicId, digest, digestKeyId: keyIdOf(this.key), name, ...(description ? { description } : {}), ownerUserId, ...scopeFields(workspaceIds), boardIds, scopes: [...scopes], createdAt: now, expiresAt, revokedAt: null, lastUsedAt: null, requestCount: 0, rotatedFromId, rotatedToId: null }, sealed: this.sealedCopy(_id, publicId, ownerUserId, token) };
  }

  // ---- THE KEY'S ENCRYPTED COPY (owner decision 2026-12-17; auth/api-token-seal.js)
  // While JARC_API_TOKEN_REVEAL_KEY is set, a key created or rotated from then on (board and Fabric) is also stored ENCRYPTED in
  // its own document (sealedSecret: AES-256-GCM under that dedicated key, bound to the document's _id, publicId and owner), so its OWNER
  // can see the full key again whenever they open its details. Nothing else changes: the digest is made, stored, verified and
  // re-hashed exactly as before, and the sealed copy plays no part in using a key.
  //   not set          nothing is sealed, nothing can be viewed, every response is as before (keysViewable is false).
  //   older keys       (created before the setting, or while it was unset) have only their one-way digest. They keep working and
  //                    can never be shown; they are never rotated, replaced or revoked by this.
  //   revoked          the sealed copy is deleted in the same update that revokes (repository revoke / revokeAny / markRotated).
  //                    A copy still on a revoked document (revoked by a build that didn't know the field, during a rollback)
  //                    is deleted when its OWNER next lists their own keys (dropOwnRevokedCopies: opening API Keys or Fabric →
  //                    API Management is enough), and when anyone revokes it again or its owner asks for it (dropRevokedCopy).
  //                    There is no start-up sweep and no bulk cleanup: while its owner never opens those pages again, the
  //                    copy stays at rest, as ciphertext of a key that no longer works, readable only with the reveal key,
  //                    until a separately approved cleanup.
  //   expired          the copy stays and can still be viewed by the owner, labelled expired (owner decision). Viewing changes
  //                    nothing on the token: the key itself stays refused everywhere and its expiry is never extended. A key
  //                    rotated WITH a grace period is not revoked (it expires when the grace ends), so its copy stays viewable
  //                    by its owner after that; a rotation that ends the old key at once revokes it and deletes its copy.
  //   key changed      a copy sealed with a key that is no longer configured (neither current nor _PREVIOUS), a changed copy, or
  //                    one moved from another document can't be opened: "unreadable". Never an error with details, never
  //                    another value; the key itself keeps authenticating (that needs only the digest).
  // The opened value is checked against the stored digest before it is returned (a copy that opens but isn't this document's
  // key is "unreadable" too). The value is never logged, never audited and never put in an error.
  get keysViewable() { return Boolean(this.revealKey); }
  // The field to add to a NEW token document: {} while no reveal key is configured.
  sealedCopy(tokenId, publicId, ownerUserId, token) {
    return this.revealKey ? { [SEALED_FIELD]: sealToken(this.revealKey, { tokenId, publicId, ownerUserId, token }) } : {};
  }
  // A refused view of ANOTHER person's key by someone who lists it (403 API_KEY_OWNER_ONLY): who and which key, at most one
  // entry per person and key in 10 minutes (as auditOnce). Never the value (nothing was read), and never for a 404.
  auditViewRefused(doc, sessionActor) {
    const key = `${doc.publicId}:${VIEW_REFUSED_ACTION}:${hex(sessionActor.userId)}`, now = Date.now();
    if (now - (this.audited.get(key) || 0) < AUDIT_THROTTLE_MS) return;
    this.audited.set(key, now);
    if (this.audited.size > 5000) this.audited.clear();
    this.repos.apiTokens.appendAudit({ action: VIEW_REFUSED_ACTION, tokenId: doc._id, ownerUserId: doc.ownerUserId, actorUserId: sessionActor.userId, actorName: sessionActor.displayName ?? null, workspaceId: doc.workspaceId ?? null, workspaceIds: doc.workspaceIds ?? null, reason: "owner_only", ...(doc.product === FABRIC_PRODUCT ? { product: FABRIC_PRODUCT } : {}) }).catch((error) => this.logger?.error?.(`[api-tokens] couldn't record an audit entry: ${error.name}`));
  }
  // A revoked key never needs its copy. Revoking deletes it in the same update; this removes one that is still there (a revoke
  // made by a build that didn't know the field, during a rollback). Never throws: the caller's answer doesn't depend on it.
  async dropRevokedCopy(tokenId) {
    if (typeof this.repos.apiTokens.dropSealedOfRevoked !== "function") return;
    try { await this.repos.apiTokens.dropSealedOfRevoked(tokenId); }
    catch (error) { this.logger?.error?.(`[api-tokens] couldn't delete a revoked key's stored copy: ${error.name}`); }
  }
  // The same when a person LISTS keys (list here, FabricTokenService.list): if the list holds a revoked key of their OWN (or is
  // too long to tell), the
  // copies still on their own revoked keys are deleted, in one statement (board and Fabric keys alike; a document without a
  // copy isn't touched). This is what makes the cleanup happen from the pages: opening API Keys or Fabric → API Management is
  // enough. Never another person's keys (an administrator listing everyone's cleans only their own), never a live or expired
  // key. Never throws and never delays an answer by failing: the list doesn't depend on it. The lists never carry the copy, so
  // whether one is still there isn't known here: the statement simply matches nothing when none is.
  async dropOwnRevokedCopies(userId, docs) {
    if (!userId || typeof this.repos.apiTokens.dropSealedOfRevokedOwnedBy !== "function") return;
    // Nothing to do when the list is complete (under the 500 it is read with) and shows no revoked key of this person's.
    if (docs.length < 500 && !docs.some((doc) => doc.revokedAt && doc.ownerUserId?.equals?.(userId))) return;
    try { await this.repos.apiTokens.dropSealedOfRevokedOwnedBy(userId); }
    catch (error) { this.logger?.error?.(`[api-tokens] couldn't delete the stored copies of a person's revoked keys: ${error.name}`); }
  }
  // API Activity's entries, newest first: up to 200 entries of every other action, exactly as before, PLUS the views and the
  // refused views, each read with a budget of its own, so that neither opening key details nor someone repeatedly asking for
  // another person's key can push created / rotated / revoked entries out of sight.
  //   views (token.secret_viewed)           the newest 200; the same key by the same person within an hour is ONE row (the
  //                                         newest, with count), at most 50 rows.
  //   refused (token.secret_view_refused)   the newest 50, one row each (already at most one per person and key in 10 minutes).
  // Every entry stays in the audit collection; only this listing groups and bounds them.
  async activityEntries(filter) {
    const [entries, views, refused] = await Promise.all([
      this.repos.apiTokens.listAudit({ ...filter, limit: 200, exceptActions: [VIEW_ACTION, VIEW_REFUSED_ACTION] }),
      this.repos.apiTokens.listAudit({ ...filter, limit: 200, actions: [VIEW_ACTION] }),
      this.repos.apiTokens.listAudit({ ...filter, limit: VIEW_ROWS, actions: [VIEW_REFUSED_ACTION] })
    ]);
    if (!views.length && !refused.length) return entries;
    const rows = [], open = new Map();
    for (const view of views) {
      const key = `${hex(view.tokenId)}:${hex(view.actorUserId)}`, row = open.get(key);
      if (row && row.at.getTime() - view.at.getTime() <= VIEW_GROUP_MS) { row.count += 1; continue; }
      const next = { ...view, count: 1 };
      open.set(key, next); rows.push(next);
    }
    return [...entries, ...rows.slice(0, VIEW_ROWS), ...refused].sort((a, b) => b.at.getTime() - a.at.getTime());
  }
  // WHO MAY VIEW A BOARD KEY: its own owner, and nobody else (owner decision 2026-12-17). `owner` is the viewer as an ELIGIBLE
  // owner (requireOwner: an active JARC user of this tenant, not blocked). This one function decides it for board keys.
  mayViewSecret(owner, doc) {
    return Boolean(owner?.actor?.userId && doc?.ownerUserId?.equals?.(owner.actor.userId));
  }
  // POST /me/api-tokens/:tokenId/secret → { available: true, secret } or { available: false, reason } (readSecret).
  // 403 FORBIDDEN: not an eligible owner. 404 NOT_FOUND: unknown ID, a Fabric token's ID, or another person's key for anyone who
  // doesn't already see it. 403 API_KEY_OWNER_ONLY: another person's key for an API administrator who sees it in their list
  // (members-only privacy as in revoke: a key entirely in workspaces hidden from them is 404, as if it didn't exist); that
  // refusal is audited (auditViewRefused), a 404 never is.
  async viewSecret(sessionActor, tokenId) {
    const owner = await this.requireOwner(sessionActor);
    const notFound = () => new ApiError(404, "NOT_FOUND", "This token doesn't exist.");
    const doc = await this.repos.apiTokens.findById(tokenId);
    if (!doc) throw notFound();
    if (!this.mayViewSecret(owner, doc)) {
      if (!this.mayAdministerKeys(sessionActor)) throw notFound();
      const listed = this.access.membersOnlyIds?.size > 0;
      if (listed && ApiTokenService.allHidden(doc, await this.hiddenFrom(sessionActor, workspacesOf(doc)))) throw notFound();
      this.auditViewRefused(doc, sessionActor);
      throw new ApiError(403, "API_KEY_OWNER_ONLY", "Only the person who owns this API key can view it.");
    }
    return this.readSecret(doc, owner.actor);
  }
  // The key of a token the caller has ALREADY been allowed to view (viewSecret here, FabricTokenService.viewSecret): shared by
  // both products. doc: the token as the lists read it (no sealed copy); viewer: { userId, displayName } of its owner.
  //   { available: true, secret }                              the full key; a token.secret_viewed audit entry was written first
  //   { available: false, reason: "revoked" }                  revoked. Its copy was deleted when it was revoked; one that is
  //                                                            still there (revoked by a build that didn't know the field) is
  //                                                            deleted now (dropRevokedCopy), and never opened
  // An EXPIRED key that isn't revoked is answered like a live one (owner decision): viewing reads the document and writes one
  // audit entry, and changes nothing on the token (not its expiry, use counters, digest or status), so it stays refused.
  //   { available: false, reason: "not_configured" }           JARC_API_TOKEN_REVEAL_KEY isn't set on this server
  //   { available: false, reason: "created_before_storage" }   the document has no sealed copy (only its digest was ever stored)
  //   { available: false, reason: "unreadable" }               a copy exists but can't be opened with the configured key(s), or
  //                                                            doesn't match this document's digest (logged, without values)
  // The sealed copy is read here only, by a query that includes the owner. If the audit entry can't be written, nothing is returned.
  async readSecret(doc, viewer, { product } = {}) {
    const unavailable = (reason) => ({ available: false, reason });
    if (!doc) return unavailable("revoked");
    if (doc.revokedAt) { await this.dropRevokedCopy(doc._id); return unavailable("revoked"); }
    if (!this.revealKey) return unavailable("not_configured");
    const held = await this.repos.apiTokens.findSealedForOwner(doc._id, viewer?.userId, { product });
    if (!held) return unavailable("revoked");
    if (held.revokedAt) { await this.dropRevokedCopy(held._id); return unavailable("revoked"); }
    const sealed = held[SEALED_FIELD];
    if (sealed === undefined || sealed === null) return unavailable("created_before_storage");
    const token = openToken([this.revealKey, this.previousRevealKey], { tokenId: held._id, publicId: held.publicId, ownerUserId: held.ownerUserId, sealed });
    const genuine = typeof token === "string" && publicIdOf(token) === held.publicId
      && (sameDigest(held.digest, digestOf(this.key, token)) || (this.previousKey ? sameDigest(held.digest, digestOf(this.previousKey, token)) : false));
    if (!genuine) {
      this.logger?.error?.(`[api-tokens] a stored key copy couldn't be read (${token === null ? "not opened with the configured reveal key" : "doesn't match its digest"}).`);
      return unavailable("unreadable");
    }
    await this.repos.apiTokens.appendAudit({ action: VIEW_ACTION, tokenId: held._id, ownerUserId: held.ownerUserId, actorUserId: viewer.userId, actorName: viewer.displayName ?? null, workspaceId: held.workspaceId ?? null, workspaceIds: held.workspaceIds ?? null, ...(held.product === FABRIC_PRODUCT ? { product: FABRIC_PRODUCT } : {}) });
    return { available: true, secret: token };
  }

  // An eligible owner's own keys, or every owner's keys for an API administrator (mayAdministerKeys). Each token's status and names
  // follow its OWNER's current access (that is what the token can reach), and the people involved are named. Members-only
  // metadata privacy applies to every viewer and every key, their own included: a workspace (and its boards) the viewer may not
  // see is left out, and ANOTHER person's key entirely in such workspaces isn't listed. The viewer's OWN key entirely in such
  // workspaces is listed in the reach-less form (hiddenOwnKey: its own name, status and dates, no workspace or board at all), so
  // its owner can always revoke it (owner requirement 2026-12-03).
  async list(sessionActor) {
    const owner = await this.requireOwner(sessionActor);
    const admin = this.mayAdministerKeys(sessionActor);
    const docs = admin ? await this.repos.apiTokens.listAll() : await this.repos.apiTokens.listForOwner(owner.actor.userId, { limit: 500 });
    await this.dropOwnRevokedCopies(owner.actor.userId, docs);
    const mayCreate = await this.creatorPermission(sessionActor, owner);
    const people = await this.peopleNamed(docs.flatMap((d) => [d.ownerUserId, d.revokedByUserId]));
    const owners = new Map(), roles = new Map();
    await Promise.all([...new Set(docs.map((d) => hex(d.ownerUserId)))].map(async (id) => owners.set(id, await this.ownerActor(new ObjectId(id)))));
    await Promise.all([...new Set(docs.flatMap((d) => workspacesOf(d).map((w) => `${hex(d.ownerUserId)}:${hex(w)}`)))].map(async (key) => {
      const [owner, workspace] = key.split(":"), actor = owners.get(owner);
      roles.set(key, actor ? await this.roleOf(actor, new ObjectId(workspace)) : null);
    }));
    // Every workspace and board named by any token, read once for the whole list (names only).
    const context = await this.scopeContext(docs);
    const hidden = await this.hiddenIn(sessionActor, docs, context);
    const restricted = await this.restrictedViewer(sessionActor);
    const own = (doc) => Boolean(sessionActor.userId && doc.ownerUserId?.equals?.(sessionActor.userId));
    return Promise.all(docs.filter((doc) => own(doc) || !ApiTokenService.allHidden(doc, hidden)).map((doc) => (ApiTokenService.allHidden(doc, hidden)
      ? this.hiddenOwnKey(doc, people)
      : this.describe(doc, owners.get(hex(doc.ownerUserId)), new Map(workspacesOf(doc).map((w) => [hex(w), roles.get(`${hex(doc.ownerUserId)}:${hex(w)}`) ?? null])), { viewerUserId: sessionActor.userId, people, context, hidden, restricted, mayCreate }))));
  }
  // The viewer's OWN key whose every workspace the viewer may not see now (members-only, MO1): only what the key itself is, never
  // where it reaches. No workspace or board name, ID, placeholder or count; status never tells whether it still reaches anything
  // ("access_unknown" while live; "revoked" / "expired" are the key's own state). It can't be rotated (that would need its scope),
  // only revoked. reach: "none_visible" (absent on every other key).
  hiddenOwnKey(doc, people) {
    const now = new Date();
    const status = doc.revokedAt ? "revoked" : doc.expiresAt <= now ? "expired" : "access_unknown";
    return {
      id: hex(doc._id), name: doc.name, description: doc.description || "", prefix: displayPrefix(doc.publicId), status, canRotate: false, mine: true, scopes: [...doc.scopes], access: accessOf(doc.scopes),
      reach: "none_visible",
      owner: { id: hex(doc.ownerUserId), name: people.get(hex(doc.ownerUserId)) ?? null },
      workspace: { id: null, name: null }, workspaces: [], boards: [],
      createdAt: iso(doc.createdAt), expiresAt: iso(doc.expiresAt), lastUsedAt: iso(doc.lastUsedAt), revokedAt: iso(doc.revokedAt), requestCount: doc.requestCount || 0,
      revokedBy: doc.revokedByUserId ? { id: hex(doc.revokedByUserId), name: people.get(hex(doc.revokedByUserId)) ?? null } : null,
      rotatedFromId: null, rotatedToId: null
    };
  }
  // The list response: { items, isKeyAdmin, canCreateKeys } (routes/api-tokens.js), and keysViewable: true ONLY while
  // JARC_API_TOKEN_REVEAL_KEY is set (absent otherwise, so the response is exactly as before): the page then offers each owner
  // their own key under Connection details. It says nothing about any particular key.
  async listResponse(sessionActor) {
    const items = await this.list(sessionActor);
    return { items, isKeyAdmin: this.mayAdministerKeys(sessionActor), canCreateKeys: await this.mayCreateKeys(sessionActor), ...(this.keysViewable ? { keysViewable: true } : {}) };
  }

  // The workspaces and boards these tokens name, as they are now: { workspaces: Map(id → doc), boards: Map(id → summary) }.
  async scopeContext(docs) {
    const workspaceIds = [...new Set(docs.flatMap((d) => workspacesOf(d).map(hex)))].map((id) => new ObjectId(id));
    const boardIds = [...new Set(docs.flatMap((d) => (d.boardIds || []).map(hex)))].map((id) => new ObjectId(id));
    const [workspaces, boards] = await Promise.all([Promise.all(workspaceIds.map((id) => this.repos.workspaces.findById(id))), this.repos.boards.findSummariesByIds(boardIds)]);
    return { workspaces: new Map(workspaces.filter(Boolean).map((w) => [hex(w._id), w])), boards: new Map(boards.map((b) => [hex(b._id), b])) };
  }

  // Display names of stored people, by ID (a person no longer stored has none).
  async peopleNamed(ids) {
    const unique = [...new Set(ids.filter(Boolean).map((id) => hex(id)))].map((id) => new ObjectId(id));
    const users = await this.repos.users.findByIds(unique);
    return new Map(users.map((u) => [hex(u._id), u.displayName || u.email || null]));
  }

  // A token's details for an API administrator: never the digest. Workspace and board names appear only while the owner still has
  // access. mine: the viewer owns it (only the owner may rotate it); owner and revokedBy name the people involved.
  // knownRoles: Map(workspace id → the owner's role there, or null), when the caller has worked them out already.
  // workspace is the first (or only) workspace, as before; workspaces lists them all. A board is named, and counted as reachable,
  // only while it is still in one of the token's workspaces and the owner can read that workspace (what the token can read now).
  // hidden: a Set of the listed workspaces (hex) the VIEWER may not see (hiddenFrom); they and the boards stored in them are left
  // out (workspace: the first workspace the viewer may see, or null). Callers that show a token to someone other than its issuer
  // pass it. The key's status stays its real status (whether it works), which names nothing.
  // restricted: the viewer can't see every listed workspace (restrictedViewer). Then a live key the viewer sees no working access
  // for is "access_unknown", never "no_access" (it may still read a hidden workspace) and never "active" through a hidden
  // workspace alone (that would link the key to it): the same answer whether or not hidden access exists.
  // mayCreate: the viewer may create keys now (rotation issues a new secret, so canRotate needs it too).
  async describe(doc, actor, knownRoles, { viewerUserId = actor?.userId ?? null, people = null, context = null, hidden = null, restricted = false, mayCreate = true } = {}) {
    const spaces = workspacesOf(doc);
    const roles = knownRoles instanceof Map ? knownRoles : new Map(await Promise.all(spaces.map(async (w) => [hex(w), actor ? await this.roleOf(actor, w) : null])));
    const readable = spaces.filter((w) => roles.get(hex(w)));
    const ctx = context || await this.scopeContext([doc]);
    const named = people || await this.peopleNamed([doc.ownerUserId, doc.revokedByUserId]);
    const now = new Date();
    const shownReadable = restricted && hidden?.size ? readable.filter((w) => !hidden.has(hex(w))) : readable;
    const status = doc.revokedAt ? "revoked" : doc.expiresAt <= now ? "expired" : shownReadable.length ? (doc.rotatedToId ? "rotating" : "active") : restricted ? "access_unknown" : "no_access";
    const mine = Boolean(viewerUserId && doc.ownerUserId?.equals?.(viewerUserId));
    const canRotate = mine && mayCreate && readable.length === spaces.length && spaces.every((w) => Access.atLeast(roles.get(hex(w)), ISSUER_ROLE) && !this.issuanceRefusal(w, roles.get(hex(w)), ctx.workspaces.get(hex(w)) || null));
    const inScope = new Set(spaces.map(hex)), canRead = new Set(readable.map(hex));
    const boardOf = (id) => { const b = ctx.boards.get(hex(id)); return b && inScope.has(hex(b.workspaceId)) && canRead.has(hex(b.workspaceId)) ? b : null; };
    const workspaceName = (id) => (canRead.has(hex(id)) ? ctx.workspaces.get(hex(id))?.name ?? null : null);
    const all = doc.boardIds.map((id) => { const b = boardOf(id); return { id: hex(id), name: b?.name ?? null, workspaceId: b ? hex(b.workspaceId) : null, archived: Boolean(b?.archived), available: Boolean(b) }; });
    const counts = new Map(spaces.map((w) => [hex(w), all.filter((b) => b.workspaceId === hex(w)).length]));
    const hides = (id) => Boolean(hidden && id && hidden.has(id));
    // A board is hidden while it is stored in a hidden workspace now, whether or not the token can still read it.
    const boardHidden = (id) => hides(ctx.boards.get(hex(id))?.workspaceId ? hex(ctx.boards.get(hex(id)).workspaceId) : null);
    const boards = all.filter((b, i) => !boardHidden(doc.boardIds[i]));
    const first = hides(hex(doc.workspaceId)) ? spaces.find((w) => !hides(hex(w))) ?? null : doc.workspaceId;
    return {
      id: hex(doc._id), name: doc.name, description: doc.description || "", prefix: displayPrefix(doc.publicId), status, canRotate, mine, scopes: [...doc.scopes], access: accessOf(doc.scopes),
      owner: { id: hex(doc.ownerUserId), name: named.get(hex(doc.ownerUserId)) ?? null },
      // (review nit: always the { id, name } shape, as before, also for a key without workspaceId.)
      workspace: { id: first === null ? null : hex(first), name: first === null ? null : workspaceName(first) },
      workspaces: spaces.filter((w) => !hides(hex(w))).map((w) => ({ id: hex(w), name: workspaceName(w), available: canRead.has(hex(w)), boardCount: counts.get(hex(w)) })),
      boards,
      createdAt: iso(doc.createdAt), expiresAt: iso(doc.expiresAt), lastUsedAt: iso(doc.lastUsedAt), revokedAt: iso(doc.revokedAt), requestCount: doc.requestCount || 0,
      revokedBy: doc.revokedByUserId ? { id: hex(doc.revokedByUserId), name: named.get(hex(doc.revokedByUserId)) ?? null } : null,
      rotatedFromId: hex(doc.rotatedFromId), rotatedToId: hex(doc.rotatedToId)
    };
  }

  // A new token with the same scope; the old one keeps working for the grace period so its integration can be updated without
  // an outage. No other token is touched. graceHours 0 ends the old one immediately. Own keys only (another person's: 404, for
  // administrators too), and only for someone who mayCreateKeys (it issues a new secret).
  async rotate(sessionActor, tokenId, raw) {
    await this.requireCreator(sessionActor);
    const body = requireBody(raw ?? {});
    allowOnly(body, ["expiresAt", "graceHours"], "the rotation");
    const graceHours = body.graceHours === undefined ? LIMITS.defaultGraceHours : body.graceHours;
    if (!Number.isInteger(graceHours) || graceHours < 0 || graceHours > LIMITS.maxGraceHours) fail(`graceHours must be a whole number from 0 to ${LIMITS.maxGraceHours}.`);
    const old = await this.repos.apiTokens.findOwned(tokenId, sessionActor.userId);
    if (!old) throw new ApiError(404, "NOT_FOUND", "This token doesn't exist.");
    const now = new Date();
    if (old.revokedAt || old.expiresAt <= now) throw conflict("TOKEN_NOT_ACTIVE", "This token has ended. Create a new one instead.");
    if (old.rotatedToId) throw conflict("TOKEN_ALREADY_ROTATED", "This token was already rotated. Rotate its replacement instead.");
    // Every workspace of the token is checked, as when it was created; the replacement keeps the boards that are still in them.
    let actor = null;
    for (const w of workspacesOf(old)) {
      actor = await this.requireIssuer(sessionActor, w, { ownToken: true });
      if (!await this.repos.workspaces.findById(w)) throw new ApiError(404, "NOT_FOUND", "This workspace doesn't exist or you don't have access to it.");
    }
    const inScope = new Set(workspacesOf(old).map(hex));
    const current = (await this.repos.boards.findSummariesByIds(old.boardIds)).filter((b) => inScope.has(hex(b.workspaceId)));
    const still = new Set(current.map((b) => hex(b._id)));
    const boards = old.boardIds.filter((id) => still.has(hex(id)));
    if (!boards.length) throw conflict("TOKEN_NO_BOARDS", "None of this token's boards are available any more. Create a new token instead.");
    // The replacement has exactly the old key's scopes. A write key is re-checked as at issuance (flag on, write on every board it
    // keeps): refused, never silently turned into a read-only key and never kept going by rotation alone.
    const scopes = [...old.scopes];
    if (scopes.includes(WRITE_SCOPE)) await this.requireWriteIssuance(actor, boards);
    const lifetime = Math.min(old.expiresAt.getTime() - old.createdAt.getTime(), latestExpiry(now).getTime() - now.getTime());
    const expiresAt = body.expiresAt === undefined ? new Date(now.getTime() + lifetime) : this.parseExpiry(body.expiresAt, now);
    // The workspaces that still hold one of its boards, in the token's own order (never one it didn't have).
    const holding = new Set(current.map((b) => hex(b.workspaceId)));
    const remaining = workspacesOf(old).filter((w) => holding.has(hex(w)));
    const { doc, token, sealed } = this.newDocument({ name: old.name, description: old.description || "", ownerUserId: actor.userId, workspaceIds: remaining, boardIds: boards, expiresAt, now, rotatedFromId: old._id, scopes });
    const graceEnds = new Date(now.getTime() + graceHours * 60 * 60 * 1000);
    const change = { rotatedToId: doc._id, expiresAt: graceEnds < old.expiresAt ? graceEnds : old.expiresAt, ...(graceHours === 0 ? { revokedAt: now } : {}) };
    await this.connection.withTransaction(async (session) => {
      if (!await this.repos.apiTokens.markRotated(old._id, actor.userId, change, { session })) throw conflict("TOKEN_ALREADY_ROTATED", "This token was already rotated or revoked.");
      await this.repos.apiTokens.insert({ ...doc, ...sealed }, { session });
      await this.repos.apiTokens.appendAudit({ action: "token.rotated", tokenId: old._id, ownerUserId: actor.userId, actorUserId: actor.userId, actorName: actor.displayName, workspaceId: old.workspaceId, workspaceIds: old.workspaceIds, scopes: [...doc.scopes], access: accessOf(doc.scopes), at: now }, { session });
    });
    return { token: await this.describe(doc, actor), secret: token, previous: await this.describe({ ...old, ...change }, actor) };
  }

  // An API administrator may end ANY token, whoever owns it and whatever anyone's role is now: it only ever removes access. The
  // administrator is recorded on the token (revokedByUserId) and in the audit, next to the owner. The token stops on its very next
  // request (verify reads it on every use). Repeating it changes nothing.
  // An eligible owner who isn't an API administrator may revoke only their OWN keys (another person's key: 404, as if it didn't
  // exist); this never needs mayCreateKeys (revoking only removes access).
  async revoke(sessionActor, tokenId) {
    const owner = await this.requireOwner(sessionActor);
    const admin = this.mayAdministerKeys(sessionActor);
    const now = new Date();
    const listed = this.access.membersOnlyIds?.size > 0;
    let hiddenOwn = false;
    if (!admin || listed) {
      const existing = await this.repos.apiTokens.findById(tokenId);
      const own = Boolean(existing?.ownerUserId?.equals?.(owner.actor.userId));
      if (!admin && !own) throw new ApiError(404, "NOT_FOUND", "This token doesn't exist.");
      // Members-only metadata privacy (as the list): ANOTHER person's key entirely in workspaces this viewer may not see answers
      // exactly like an unknown key and is not revoked by them (administrators included). The viewer's OWN such key is always
      // revocable by its owner; the answer then names no workspace or board (hiddenOwnKey). Only while something is listed.
      const allHidden = listed && existing && ApiTokenService.allHidden(existing, await this.hiddenFrom(sessionActor, workspacesOf(existing)));
      if (allHidden && !own) throw new ApiError(404, "NOT_FOUND", "This token doesn't exist.");
      hiddenOwn = Boolean(allHidden && own);
    }
    const revoked = await this.repos.apiTokens.revokeAny(tokenId, sessionActor.userId, now);
    if (revoked) await this.repos.apiTokens.appendAudit({ action: "token.revoked", tokenId, ownerUserId: revoked.ownerUserId, actorUserId: sessionActor.userId, actorName: sessionActor.displayName ?? null, workspaceId: revoked.workspaceId, workspaceIds: revoked.workspaceIds, at: now });
    const doc = revoked || await this.repos.apiTokens.findById(tokenId);
    if (!doc) throw new ApiError(404, "NOT_FOUND", "This token doesn't exist.");
    // Revoked earlier (repeating changes nothing else): a stored copy that is still there is deleted now (dropRevokedCopy).
    if (!revoked && doc.revokedAt) await this.dropRevokedCopy(doc._id);
    if (hiddenOwn) return { token: this.hiddenOwnKey(doc, await this.peopleNamed([doc.ownerUserId, doc.revokedByUserId])) };
    const context = await this.scopeContext([doc]);
    return { token: await this.describe(doc, await this.ownerActor(doc.ownerUserId), undefined, { viewerUserId: sessionActor.userId, context, hidden: await this.hiddenIn(sessionActor, [doc], context), restricted: await this.restrictedViewer(sessionActor) }) };
  }

  // API Activity: the newest audit entries (created, rotated, revoked, refused or failed use), with the token's safe label (name and
  // prefix, never its secret or digest) and the people involved. Each entry is what the audit stored; nothing is worked out again.
  // An eligible owner sees the entries about their own keys only; an API administrator every entry.
  async activity(sessionActor) {
    const owner = await this.requireOwner(sessionActor);
    const entries = await this.activityEntries(this.mayAdministerKeys(sessionActor) ? { all: true } : { ownerUserId: owner.actor.userId });
    const tokens = new Map((await this.repos.apiTokens.findManyByIds([...new Set(entries.map((e) => hex(e.tokenId)).filter(Boolean))].map((id) => new ObjectId(id)))).map((t) => [hex(t._id), t]));
    const people = await this.peopleNamed(entries.flatMap((e) => [e.ownerUserId, e.actorUserId]));
    const workspaces = new Map((await this.repos.workspaces.list()).map((w) => [hex(w._id), w.name]));
    const person = (id, fallback = null) => (id ? { id: hex(id), name: people.get(hex(id)) ?? fallback } : null);
    const spacesOf = (e) => (Array.isArray(e.workspaceIds) && e.workspaceIds.length ? e.workspaceIds : e.workspaceId ? [e.workspaceId] : []);
    // Listed workspaces this viewer may not see (hiddenFrom): the entries' and the tokens' workspaces and, only while a workspace is
    // listed, the workspaces the tokens' boards are stored in now (one extra read), so a hidden board's ID isn't listed either. An
    // entry whose workspaces, or whose key's workspaces, are all hidden is left out; otherwise only the hidden ones are.
    const boardIds = [...new Set([...tokens.values()].flatMap((t) => (t.boardIds || []).map(hex)))];
    const boardSpace = this.access.membersOnlyIds?.size > 0 && boardIds.length ? new Map((await this.repos.boards.findSummariesByIds(boardIds.map((id) => new ObjectId(id)))).map((b) => [hex(b._id), b.workspaceId])) : new Map();
    const hidden = await this.hiddenFrom(sessionActor, [...entries.flatMap(spacesOf), ...[...tokens.values()].flatMap(workspacesOf), ...boardSpace.values()]);
    const shows = (w) => !hidden.has(hex(w));
    const space = (w) => ({ id: hex(w), name: workspaces.get(hex(w)) ?? null });
    const shownBoard = (id) => !boardSpace.has(hex(id)) || !hidden.has(hex(boardSpace.get(hex(id))));
    const shownEntry = (e) => {
      if (!hidden.size) return true;
      const spaces = spacesOf(e), t = tokens.get(hex(e.tokenId));
      return !(spaces.length && !spaces.some(shows)) && !(t && ApiTokenService.allHidden(t, hidden));
    };
    return {
      items: entries.filter(shownEntry).map((e) => { const t = tokens.get(hex(e.tokenId)); const first = e.workspaceId && !shows(e.workspaceId) ? spacesOf(e).find(shows) ?? null : e.workspaceId; return {
        action: e.action, at: iso(e.at), reason: e.reason || null,
        // count: only on a "token.secret_viewed" row that stands for several views (activityEntries); `at` is the newest of them.
        ...(e.count > 1 ? { count: e.count } : {}),
        // Issuance entries (created, rotated) since write access: the scopes issued and "read" | "read_write"; absent on others.
        ...(Array.isArray(e.scopes) ? { scopes: [...e.scopes], access: accessOf(e.scopes) } : {}),
        // boardIds: the token's boards (identifiers, not secrets), so Activity can be filtered by board. Requests aren't logged per board.
        token: e.tokenId ? { id: hex(e.tokenId), name: t?.name ?? null, prefix: t ? displayPrefix(t.publicId) : null, boardIds: (t?.boardIds || []).filter(shownBoard).map(hex) } : null,
        actor: person(e.actorUserId, e.actorName || null), owner: person(e.ownerUserId),
        workspace: first ? space(first) : null,
        workspaces: spacesOf(e).filter(shows).map(space)
      }; })
    };
  }

  // ---- Using a token
  // The token text → its document, or a refusal. Only someone holding the right secret learns that a token was revoked or expired.
  //
  // KEY ROTATION (JARC_API_TOKEN_KEY_PREVIOUS = the key being retired, JARC_API_TOKEN_KEY = the new one). While a previous key
  // is configured, the digest is worked out with BOTH keys on every request (whether or not the document exists, whichever
  // matches), and both comparisons are constant-time, so the time taken doesn't tell which key a token was stored under. A token
  // that matches only the previous key is authenticated as before and its stored digest is replaced by the current key's
  // (rehashDigest, conditional on the old digest: concurrent requests re-hash once, one "token.rehashed" audit entry, no secret).
  // Only live tokens are re-hashed (a revoked or expired one is refused as before and left alone). Unset: exactly as a03345c.
  //
  // ROLLBACK: code without this (a03345c and earlier) knows one key only. After tokens have been re-hashed, it must run with
  // JARC_API_TOKEN_KEY = the NEW key; tokens not yet re-hashed (still on the old key) then fail with 401 until they are used once
  // more on this code or re-issued. With JARC_API_TOKEN_KEY = the OLD key instead, the re-hashed tokens fail. Count both groups
  // first with scripts/api-token-key-status.js (digestKeyId).
  digestWith(key, token) { return digestOf(key, token); }
  async verify(token) {
    const publicId = publicIdOf(token);
    if (!publicId) throw invalidToken();
    const doc = await this.repos.apiTokens.findByPublicId(publicId);
    const digest = this.digestWith(this.key, token); // worked out whether or not the document exists
    const previous = this.previousKey ? this.digestWith(this.previousKey, token) : null;
    const stored = doc ? doc.digest : "";
    const matchesCurrent = sameDigest(stored, digest);
    const matchesPrevious = previous !== null && sameDigest(stored, previous); // compared even when the current key matched
    if (!doc || (!matchesCurrent && !matchesPrevious)) {
      if (doc) this.auditOnce(doc, "token.auth_failed", "wrong secret");
      throw invalidToken();
    }
    const now = new Date();
    if (doc.revokedAt) { this.auditOnce(doc, "token.use_refused", "revoked"); throw new ApiError(401, "TOKEN_REVOKED", "This API token has been revoked."); }
    if (doc.expiresAt <= now) { this.auditOnce(doc, "token.use_refused", "expired"); throw new ApiError(401, "TOKEN_EXPIRED", "This API token has expired. Create or rotate a token in JARC."); }
    // Settle window after start: authenticated on the previous key, not re-hashed yet (the next use after the window does it).
    if (!matchesCurrent) return Date.now() >= this.rehashAfter ? this.rehash(doc, digest) : doc;
    return doc;
  }
  // The token was presented with its right secret; only its stored digest is on the previous key. A failure to save is logged
  // (no values) and the request goes on: the token is still valid, and the next use tries again.
  async rehash(doc, digest) {
    const digestKeyId = keyIdOf(this.key);
    try {
      if (await this.repos.apiTokens.rehashDigest(doc._id, doc.digest, digest, digestKeyId)) {
        await this.repos.apiTokens.appendAudit({ action: "token.rehashed", tokenId: doc._id, ownerUserId: doc.ownerUserId, workspaceId: doc.workspaceId ?? null, workspaceIds: doc.workspaceIds ?? null, reason: "key rotation", ...(doc.product === FABRIC_PRODUCT ? { product: FABRIC_PRODUCT } : {}) })
          .catch((error) => this.logger?.error?.(`[api-tokens] couldn't record an audit entry: ${error.name}`));
      }
    } catch (error) { this.logger?.error?.(`[api-tokens] couldn't re-hash a token under the current key: ${error.name}`); return doc; }
    return { ...doc, digest, digestKeyId };
  }

  // The owner's access right now. A separate step so rate limiting can come first.
  async authorize(doc) {
    if (!doc.scopes.includes("read")) throw new ApiError(403, "INSUFFICIENT_SCOPE", "This API token doesn't allow reading.");
    const actor = await this.ownerActor(doc.ownerUserId);
    if (!actor) { this.auditOnce(doc, "token.use_refused", "owner disabled"); throw new ApiError(403, "TOKEN_OWNER_DISABLED", "The person who created this API token can no longer use JARC."); }
    // Each of the token's workspaces, now. A token keeps reading the workspaces its owner can still read; with none left it stops.
    // A members-only validation workspace (Access.validationWorkspace: listed AND marked; a listed workspace that can't be read
    // counts as one) is never reachable with any API key, whenever the key was issued and whoever owns it (owner decision MO1,
    // EM plan 53 §12): refusing issuance alone would leave keys made before listing working.
    const spaces = workspacesOf(doc);
    const closed = await Promise.all(spaces.map(async (w) => this.access.membersOnlyWorkspace(w) && this.access.validationWorkspace(await this.repos.workspaces.findById(w) || { _id: w })));
    const roles = await Promise.all(spaces.map((w, i) => (closed[i] ? null : this.roleOf(actor, w))));
    const readable = spaces.filter((_, i) => roles[i]);
    if (!readable.length) { this.auditOnce(doc, "token.use_refused", closed.some(Boolean) ? "validation workspace" : "owner lost access"); throw new ApiError(403, "TOKEN_ACCESS_REVOKED", "The person who created this API token no longer has access to its workspace."); }
    return { actor, role: roles.find(Boolean), workspaceIds: readable };
  }

  // ---- Writing with a key (external write API; contract §3). EVERY write request, after verify():
  //   authorizeWrite(doc, board, operation) → { actor, board, role }
  //     doc        the verified key document (verify)
  //     board      the target board as the route found it (at least { _id }); for an existing record, ITS board
  //     operation  "record.create" | "record.edit" | "record.archive"
  //   actor      the owner as an employee session of theirs would act on this board now: { userId, kind: "api_token_owner",
  //              isSystemAdmin: false, account, displayName, via: { kind: "api_token", tokenId, tokenName } } (frozen). Never a
  //              system administrator, never the JARC.Admin app role, and kind is not "entra", so no Entra-identity permission
  //              (API, Fabric, Employee or Drive administration) can ever be derived from it.
  //   board      the board read again now (access.board), role the owner's workspace role there (MEMBER or above).
  // Refusals (ApiError), checked in this order (key → owner eligible → board permission):
  //   401 TOKEN_REVOKED / TOKEN_EXPIRED  (verify refuses these first; repeated here so this check stands on its own)
  //   403 WRITE_DISABLED        JARC_FEATURE_API_WRITE is off
  //   403 INSUFFICIENT_SCOPE    the key has no records.write (every read-only key, every Fabric key)
  //   403 WRITE_BOARD_NOT_ALLOWED  JARC_FEATURE_API_WRITE=restricted and the board isn't in JARC_API_WRITE_BOARD_IDS (by _id or
  //                             number); nobody is exempt
  //   404 NOT_FOUND            the board isn't one of the key's boards, no longer exists, is no longer in one of the key's
  //                             workspaces, or the owner can't see it now (out of scope = missing)
  //   403 TOKEN_OWNER_DISABLED  the owner isn't an active user of this tenant (Employee Management suspend/revoke, disabled), or
  //                             their account is blocked in Account Management (as reads)
  //   403 WRITE_NOT_PERMITTED   a members-only validation workspace (never reachable with any key, as for reads), the owner's
  //                             current role there is below MEMBER, or the board is a read-only synchronized board
  // Nothing is audited here (the write routes audit their refusals). Being an API administrator or allowed to create keys plays no
  // part. JARC suspension, key revocation and a removed board permission act on the next request.
  async authorizeWrite(doc, board, operation) {
    if (!WRITE_OPERATIONS.includes(operation)) throw new Error(`authorizeWrite: unknown operation ${operation}.`);
    if (!doc || doc.revokedAt) throw new ApiError(401, "TOKEN_REVOKED", "This API token has been revoked.");
    if (!(doc.expiresAt instanceof Date) || doc.expiresAt <= new Date()) throw new ApiError(401, "TOKEN_EXPIRED", "This API token has expired. Create or rotate a token in JARC.");
    if (!this.write.enabled) throw new ApiError(403, "WRITE_DISABLED", "Write access for API keys is turned off in JARC.");
    if (!isWriteKey(doc)) throw new ApiError(403, "INSUFFICIENT_SCOPE", "This API key is read-only. Create a key with \"Read and write records\" to change records.");
    const notFound = () => new ApiError(404, "NOT_FOUND", "This board doesn't exist or this API key can't reach it.");
    const boardId = board?._id;
    // Restricted writes: only the listed boards, for every key and owner (API administrators included), before anything else
    // about the owner or the board is read. A board that isn't an ObjectId falls through to NOT_FOUND below.
    if (this.writeBoards && boardId instanceof ObjectId && (await this.boardsOutsideWriteList([boardId])).length) throw boardNotAllowed();
    if (!(boardId instanceof ObjectId) || !(doc.boardIds || []).some((id) => hex(id) === hex(boardId))) throw notFound();
    // Where the board is NOW (a moved board leaves the key's reach, as for reads).
    const where = await this.repos.boards.workspaceOf(boardId);
    if (!where?.workspaceId || !workspacesOf(doc).some((w) => hex(w) === hex(where.workspaceId))) throw notFound();
    const owner = await this.ownerRecord(doc.ownerUserId);
    if (!owner) throw new ApiError(403, "TOKEN_OWNER_DISABLED", "The person who created this API token can no longer use JARC.");
    const { user, account } = owner;
    // Members-only validation workspace: closed to every key, whoever owns it (as authorize() for reads).
    if (this.access.membersOnlyWorkspace(where.workspaceId) && this.access.validationWorkspace(await this.repos.workspaces.findById(where.workspaceId) || { _id: where.workspaceId })) {
      throw new ApiError(403, "WRITE_NOT_PERMITTED", "API keys can't change records in this validation workspace.");
    }
    const actor = Object.freeze({ userId: user._id, kind: "api_token_owner", isSystemAdmin: false, account, displayName: user.displayName || user.email || null, via: Object.freeze({ kind: "api_token", tokenId: doc._id, tokenName: doc.name }) });
    // The owner's CURRENT role, exactly as their own session's record-create check (minus any system administrator status): open
    // access gives every employee write on every unlisted workspace; a members-only workspace needs a real membership.
    let found;
    try { found = await this.access.board(actor, boardId, "MEMBER"); } // WRITER_ROLE, literal for the authz-parity inventory
    catch (error) {
      if (!(error instanceof ApiError)) throw error;
      if (error.status === 404) throw notFound();
      if (error.status === 403) throw new ApiError(403, "WRITE_NOT_PERMITTED", "The person who created this API key can't add or edit records on this board now.");
      throw error;
    }
    if (found.board?.source?.readOnly) throw new ApiError(403, "WRITE_NOT_PERMITTED", "This board is synchronized from monday.com and is read-only in JARC.");
    // Moved between the two reads: still only within the key's workspaces.
    if (!found.board?.workspaceId || !workspacesOf(doc).some((w) => hex(w) === hex(found.board.workspaceId))) throw notFound();
    return { actor, board: found.board, role: found.role };
  }

  // lastUsedAt and a request count, at most once a minute per token. Failing to record it never fails the request.
  async recordUse(doc, now = new Date()) {
    const key = doc.publicId, use = this.uses.get(key) || { pending: 0, savedAt: 0 };
    use.pending += 1;
    this.uses.set(key, use);
    if (now.getTime() - use.savedAt < USE_RECORD_INTERVAL_MS) return;
    const requests = use.pending;
    use.pending = 0; use.savedAt = now.getTime();
    if (this.uses.size > 5000) this.uses.clear();
    try { await this.repos.apiTokens.recordUse(doc._id, now, requests); }
    catch (error) { this.logger?.error?.(`[api-tokens] couldn't record token use: ${error.name}`); }
  }

  // Refused or failed use, at most one entry per token and reason in 10 minutes, so that a misconfigured client can't fill the log.
  auditOnce(doc, action, reason) {
    const key = `${doc.publicId}:${action}:${reason}`, now = Date.now();
    if (now - (this.audited.get(key) || 0) < AUDIT_THROTTLE_MS) return;
    this.audited.set(key, now);
    if (this.audited.size > 5000) this.audited.clear();
    this.repos.apiTokens.appendAudit({ action, tokenId: doc._id, ownerUserId: doc.ownerUserId, workspaceId: doc.workspaceId, workspaceIds: doc.workspaceIds, reason, ...(doc.product === FABRIC_PRODUCT ? { product: FABRIC_PRODUCT } : {}) }).catch((error) => this.logger?.error?.(`[api-tokens] couldn't record an audit entry: ${error.name}`));
  }
}

// ---- Fabric Data API tokens (product: "fabric")
// The same documents, digest, publicId, display prefix, expiry rules (latestExpiry), revocation, recordUse and audit as board tokens,
// through the ApiTokenService above; only who may issue and use them differs. A Fabric token is
//   { ..., product: "fabric", scopes: [one or both dataset scopes, optionally "fabric.sensitive.read"], boardIds: [] }
// with no workspace fields, so the board API refuses it (authorize() needs "read") and it never reaches a board. One token is
// never both: the board create accepts only ["read"] and this one only the fabric.* scopes.
//
// SCOPES (all read-only; any other string, including the earlier fabric_data.* names, is refused when issuing and at use):
//   fabric.sales.read      the sales dataset
//   fabric.inventory.read  the inventory dataset
//   fabric.sensitive.read  the sensitive fields of the datasets the token reads: only together with at least one dataset scope,
//                          and only issued by an administrator who is a sensitive reader
// A Fabric token always has at least one dataset scope. Scopes are stored in the order sales, inventory, sensitive.
//
// Authority never comes from workspace roles, open access (development_shared, beta open editing) or JARC.Admin. It comes from the
// injected permissions, each given a verified Microsoft Entra identity { kind: "entra", tenantId, entraObjectId }:
//   isApiAdmin(identity)         may issue Fabric tokens, and list, revoke and read the activity of THEIR OWN (FABRIC_API_ADMIN_OIDS
//                                ∩ readers). Another person's token is "doesn't exist" (404) to them. A token's secret is
//                                shown again ONLY to its own owner, and only for a token that has an encrypted copy (created
//                                while JARC_API_TOKEN_REVEAL_KEY is set; THE KEY'S ENCRYPTED COPY above): viewSecret below.
//                                Without that setting it never exists anywhere after creation, whoever asks (as before).
//   isApiOversight(identity)     optional: may also list, revoke and read the activity of EVERY Fabric token (FABRIC_API_OVERSIGHT_OIDS
//                                ∩ administrators). Not given: nobody has oversight (fails closed). Oversight never includes
//                                viewing another person's key (403 API_KEY_OWNER_ONLY): managing a key isn't using it.
//   isReader(identity)           may read both Fabric datasets (FABRIC_DATA_READER_OIDS)
//   isSensitiveReader(identity)  may also read the sensitive fields (FABRIC_DATA_COST_READER_OIDS); isCostReader is accepted as
//                                the earlier name of the same check
//   isCustomerLedgerReader(identity)            optional: may read the customer ledger (FABRIC_CUSTOMER_LEDGER_READER_OIDS ∩
//                                readers). Not given: nobody (fails closed: fabric.customerLedger.read can't be issued or used).
//   isCustomerLedgerSensitiveReader(identity)   optional: may also read the ledger's sensitive fields
//                                (FABRIC_CUSTOMER_LEDGER_SENSITIVE_OIDS). Not given: nobody. isSensitiveReader never implies it.
//   isPurchaseOrdersSensitiveReader(identity)   optional: may also read Purchase Orders' sensitive fields
//                                (FABRIC_PURCHASE_ORDERS_SENSITIVE_OIDS). Not given: nobody. No other check implies it.
// For a session the identity is the session actor (verified at sign-in); for a token it is the OWNER as stored in the users
// collection now (tenant + Entra object ID, as ownerActor uses), re-checked on every request.
// The customer ledger (datasets.js customerLedger, audience customerLedgerReaders) has its own explicit scopes, never implied by
// any other: fabric.customerLedger.read (issued only by a ledger reader, used only while the OWNER is one) and
// fabric.customerLedger.sensitive.read (only together with it; issued only by, and used only while the owner is, on
// FABRIC_CUSTOMER_LEDGER_SENSITIVE_OIDS). fabric.sensitive.read covers the sales/inventory sensitive fields only, and the ledger
// sensitive scope covers the ledger's only (req.fabricAccess.sensitive vs customerLedgerSensitive; datasets.js sensitiveFor).
// Tokens issued before these scopes existed never name them, so they gain nothing (404 on /external/fabric/customerLedger/*).
// Purchase Orders (datasets.js purchaseOrders, audience readers) likewise has its own explicit scopes, never implied by any other:
// fabric.purchaseOrders.read (any Fabric API administrator may issue it: every reader reads the dataset) and
// fabric.purchaseOrders.sensitive.read (only together with it; issued only by, and used only while the owner is, on
// FABRIC_PURCHASE_ORDERS_SENSITIVE_OIDS). fabric.sensitive.read never unlocks a Purchase Orders field, and no existing scope maps
// to the dataset: a key issued before these scopes existed gets 403 INSUFFICIENT_SCOPE on /external/fabric/purchaseOrders/*.
// Sales Orders (datasets.js salesOrders, audience readers) has ONE explicit scope, fabric.salesOrders.read (any Fabric API
// administrator who is a reader may issue it). No other scope maps to it: in particular fabric.sales.read reads the Sales dataset
// (FactSales) only, so a key issued before this scope existed gets 403 INSUFFICIENT_SCOPE on /external/fabric/salesOrders/*. The
// dataset has no sensitive field, so there is no sensitive scope for it.
// The Receiving Report (datasets.js receivingReport, audience readers) has its own explicit scopes, exactly as Purchase Orders:
// fabric.receivingReport.read (any Fabric API administrator who is a reader may issue it) and
// fabric.receivingReport.sensitive.read (only together with it; issued only by, and used only while the owner is, on
// FABRIC_RECEIVING_REPORT_SENSITIVE_OIDS). No other scope maps to the dataset or unlocks its sensitive field, and its sensitive
// scope unlocks no other dataset's: a key issued before these scopes existed gets 403 INSUFFICIENT_SCOPE on
// /external/fabric/receivingReport/*.
// Issuance (datasets.js issuance, audience readers) has its own explicit scopes in the same way: fabric.issuance.read (any Fabric
// API administrator who is a reader may issue it) and fabric.issuance.sensitive.read (only together with it; issued only by, and
// used only while the owner is, on FABRIC_ISSUANCE_SENSITIVE_OIDS). No other scope maps to the dataset or unlocks its sensitive
// fields, and its sensitive scope unlocks no other dataset's: a key issued before these scopes existed gets 403
// INSUFFICIENT_SCOPE on /external/fabric/issuance/*.
// A key's datasets come ONLY from FABRIC_DATASET_SCOPES below, never from its owner's session grants, and a missing or empty
// scope list never means "all".
const FABRIC_SCOPES = Object.freeze({
  sales: "fabric.sales.read", inventory: "fabric.inventory.read", sensitive: "fabric.sensitive.read",
  customerLedger: "fabric.customerLedger.read", customerLedgerSensitive: "fabric.customerLedger.sensitive.read",
  purchaseOrders: "fabric.purchaseOrders.read", purchaseOrdersSensitive: "fabric.purchaseOrders.sensitive.read",
  salesOrders: "fabric.salesOrders.read",
  receivingReport: "fabric.receivingReport.read", receivingReportSensitive: "fabric.receivingReport.sensitive.read",
  issuance: "fabric.issuance.read", issuanceSensitive: "fabric.issuance.sensitive.read"
});
// Dataset scope → dataset name (in DATASET_NAMES order).
const FABRIC_DATASET_SCOPES = Object.freeze({ [FABRIC_SCOPES.sales]: "sales", [FABRIC_SCOPES.inventory]: "inventory", [FABRIC_SCOPES.customerLedger]: "customerLedger", [FABRIC_SCOPES.purchaseOrders]: "purchaseOrders", [FABRIC_SCOPES.salesOrders]: "salesOrders", [FABRIC_SCOPES.receivingReport]: "receivingReport", [FABRIC_SCOPES.issuance]: "issuance" });
// The stored order of a token's scopes (new scopes are appended, so stored lists of earlier keys keep their order).
const FABRIC_SCOPE_ORDER = Object.freeze([FABRIC_SCOPES.sales, FABRIC_SCOPES.inventory, FABRIC_SCOPES.sensitive, FABRIC_SCOPES.customerLedger, FABRIC_SCOPES.customerLedgerSensitive, FABRIC_SCOPES.purchaseOrders, FABRIC_SCOPES.purchaseOrdersSensitive, FABRIC_SCOPES.salesOrders, FABRIC_SCOPES.receivingReport, FABRIC_SCOPES.receivingReportSensitive, FABRIC_SCOPES.issuance, FABRIC_SCOPES.issuanceSensitive]);
// The datasets a list of scopes grants, in a fixed order; [] for anything that isn't an array.
const fabricDatasetsOf = (scopes) => (Array.isArray(scopes) ? Object.keys(FABRIC_DATASET_SCOPES).filter((s) => scopes.includes(s)).map((s) => FABRIC_DATASET_SCOPES[s]) : []);
// Of the datasets a token's scopes name, those its owner may read now (ownerAccess): the customer ledger only while the owner is a
// ledger reader; sales and inventory whenever the owner is a reader at all (checked before this).
const grantedDatasetsOf = (scopes, access) => fabricDatasetsOf(scopes).filter((ds) => ds !== "customerLedger" || access?.customerLedger === true);

// The injected checks, with isSensitiveReader taken from isCostReader when only the earlier name is given.
function fabricPermissionsOf(permissions) {
  const checks = { isApiAdmin: permissions?.isApiAdmin, isReader: permissions?.isReader, isSensitiveReader: permissions?.isSensitiveReader ?? permissions?.isCostReader };
  for (const [name, check] of Object.entries(checks)) if (typeof check !== "function") throw new Error(`Fabric API tokens need permissions.${name}.`);
  const optional = {};
  for (const name of ["isApiOversight", "isCustomerLedgerReader", "isCustomerLedgerSensitiveReader", "isPurchaseOrdersSensitiveReader", "isReceivingReportSensitiveReader", "isIssuanceSensitiveReader"]) {
    const check = permissions?.[name];
    if (check !== undefined && typeof check !== "function") throw new Error(`Fabric API tokens: permissions.${name} must be a function.`);
    optional[name] = check || (() => false); // not given: nobody (fails closed)
  }
  return Object.freeze({ ...checks, ...optional });
}

class FabricTokenService {
  constructor({ tokens, permissions }) {
    if (!(tokens instanceof ApiTokenService)) throw new Error("Fabric API tokens need the API token service.");
    this.tokens = tokens; this.permissions = fabricPermissionsOf(permissions);
  }
  get repos() { return this.tokens.repos; }

  // A stored person's verified identity, as the permission checks take it.
  static identityOf(user) { return Object.freeze({ kind: "entra", tenantId: user.tenantId, entraObjectId: user.entraObjectId }); }
  sessionIdentity(sessionActor) {
    return sessionActor?.kind === "entra" ? Object.freeze({ kind: "entra", tenantId: sessionActor.tenantId, entraObjectId: sessionActor.entraObjectId }) : null;
  }
  isAdmin(sessionActor) {
    const identity = this.sessionIdentity(sessionActor);
    return Boolean(identity && this.permissions.isApiAdmin({ ...sessionActor, ...identity }));
  }
  requireAdmin(sessionActor) {
    if (!this.isAdmin(sessionActor)) throw new ApiError(403, "FABRIC_API_ADMIN_REQUIRED", "Only Fabric API administrators can manage Fabric API tokens.");
  }
  // Oversight of every person's Fabric tokens: an administrator who is also in the oversight list.
  hasOversight(sessionActor) {
    const identity = this.sessionIdentity(sessionActor);
    return Boolean(identity && this.isAdmin(sessionActor) && this.permissions.isApiOversight({ ...sessionActor, ...identity }));
  }
  scopeOf(sessionActor) { return this.hasOversight(sessionActor) ? "all" : "own"; }
  // Whether this session may see and act on this token: its owner, or someone with oversight.
  mayManage(sessionActor, doc) {
    return Boolean(doc && ((sessionActor?.userId && doc.ownerUserId && hex(doc.ownerUserId) === hex(sessionActor.userId)) || this.hasOversight(sessionActor)));
  }

  // At least one dataset scope (fabric.sales.read, fabric.inventory.read, fabric.customerLedger.read, fabric.purchaseOrders.read),
  // optionally fabric.sensitive.read (only with sales or inventory), fabric.customerLedger.sensitive.read (only with the ledger)
  // and fabric.purchaseOrders.sensitive.read (only with purchase orders), each once, and nothing else (in any order; returned in
  // the stored order). Who may issue which is checked in create().
  parseScopes(value) {
    const known = Array.isArray(value) && value.every((s) => typeof s === "string" && FABRIC_SCOPE_ORDER.includes(s)) && new Set(value).size === value.length;
    const datasets = known ? fabricDatasetsOf(value) : [];
    const valid = known && datasets.length >= 1
      && (!value.includes(FABRIC_SCOPES.sensitive) || datasets.includes("sales") || datasets.includes("inventory"))
      && (!value.includes(FABRIC_SCOPES.customerLedgerSensitive) || datasets.includes("customerLedger"))
      && (!value.includes(FABRIC_SCOPES.purchaseOrdersSensitive) || datasets.includes("purchaseOrders"))
      && (!value.includes(FABRIC_SCOPES.receivingReportSensitive) || datasets.includes("receivingReport"))
      && (!value.includes(FABRIC_SCOPES.issuanceSensitive) || datasets.includes("issuance"));
    if (!valid) fail(`scopes must include "${FABRIC_SCOPES.sales}", "${FABRIC_SCOPES.inventory}", "${FABRIC_SCOPES.customerLedger}", "${FABRIC_SCOPES.purchaseOrders}", "${FABRIC_SCOPES.salesOrders}", "${FABRIC_SCOPES.receivingReport}" and/or "${FABRIC_SCOPES.issuance}", optionally with "${FABRIC_SCOPES.sensitive}" (with sales or inventory), "${FABRIC_SCOPES.customerLedgerSensitive}" (with the customer ledger), "${FABRIC_SCOPES.purchaseOrdersSensitive}" (with purchase orders), "${FABRIC_SCOPES.receivingReportSensitive}" (with the receiving report) and "${FABRIC_SCOPES.issuanceSensitive}" (with issuance), each once: Fabric API tokens are read-only.`);
    return FABRIC_SCOPE_ORDER.filter((s) => value.includes(s));
  }

  // What this session may put on a new token beyond sales and inventory (decided now, from the verified session identity):
  // { sensitive, customerLedger, customerLedgerSensitive, purchaseOrders, purchaseOrdersSensitive }. The panel shows a checkbox
  // only for what is true here. purchaseOrders: every administrator who is a reader (the dataset is every reader's).
  issuable(sessionActor) {
    const identity = this.sessionIdentity(sessionActor);
    if (!identity || !this.isAdmin(sessionActor)) return Object.freeze({ sensitive: false, customerLedger: false, customerLedgerSensitive: false, purchaseOrders: false, purchaseOrdersSensitive: false, salesOrders: false, receivingReport: false, receivingReportSensitive: false, issuance: false, issuanceSensitive: false });
    const read = Boolean(this.permissions.isReader(identity));
    const customerLedger = read && Boolean(this.permissions.isCustomerLedgerReader(identity));
    return Object.freeze({
      sensitive: read && Boolean(this.permissions.isSensitiveReader(identity)),
      customerLedger, customerLedgerSensitive: customerLedger && Boolean(this.permissions.isCustomerLedgerSensitiveReader(identity)),
      purchaseOrders: read, purchaseOrdersSensitive: read && Boolean(this.permissions.isPurchaseOrdersSensitiveReader(identity)),
      // Sales Orders: every administrator who is a reader (the dataset is every reader's; it has no sensitive scope).
      salesOrders: read,
      // The Receiving Report: every administrator who is a reader; its sensitive field only from its own list.
      receivingReport: read, receivingReportSensitive: read && Boolean(this.permissions.isReceivingReportSensitiveReader(identity)),
      // Issuance: every administrator who is a reader; its sensitive fields only from its own list.
      issuance: read, issuanceSensitive: read && Boolean(this.permissions.isIssuanceSensitiveReader(identity))
    });
  }

  // { name, description?, scopes, expiresAt } → { token, secret } (the secret in this answer; its digest is stored and, while
  // JARC_API_TOKEN_REVEAL_KEY is set, an encrypted copy for its owner: viewSecret).
  async create(sessionActor, raw) {
    this.requireAdmin(sessionActor);
    const body = requireBody(raw);
    allowOnly(body, ["name", "description", "scopes", "expiresAt"], "the token");
    const name = text(body.name, "name", { max: 100, required: true });
    const description = body.description === undefined || body.description === null ? "" : text(body.description, "description", { max: 500 });
    const scopes = this.parseScopes(body.scopes);
    const now = new Date();
    const expiresAt = this.tokens.parseExpiry(body.expiresAt, now);
    if (scopes.includes(FABRIC_SCOPES.sensitive) && !this.permissions.isSensitiveReader(this.sessionIdentity(sessionActor))) {
      throw new ApiError(403, "FABRIC_SENSITIVE_ACCESS_REQUIRED", "Only a Fabric API administrator who can read sensitive fields can issue a token that reads them.");
    }
    const may = this.issuable(sessionActor);
    if (scopes.includes(FABRIC_SCOPES.customerLedger) && !may.customerLedger) {
      throw new ApiError(403, "FABRIC_CUSTOMER_LEDGER_ACCESS_REQUIRED", "Only a Fabric API administrator who can read the Customer Ledger can issue a token that reads it.");
    }
    if (scopes.includes(FABRIC_SCOPES.customerLedgerSensitive) && !may.customerLedgerSensitive) {
      throw new ApiError(403, "FABRIC_CUSTOMER_LEDGER_SENSITIVE_ACCESS_REQUIRED", "Only a Fabric API administrator who can read the Customer Ledger's sensitive fields can issue a token that reads them.");
    }
    if (scopes.includes(FABRIC_SCOPES.purchaseOrders) && !may.purchaseOrders) {
      throw new ApiError(403, "FABRIC_PURCHASE_ORDERS_ACCESS_REQUIRED", "Only a Fabric API administrator who can read Purchase Orders can issue a token that reads them.");
    }
    if (scopes.includes(FABRIC_SCOPES.purchaseOrdersSensitive) && !may.purchaseOrdersSensitive) {
      throw new ApiError(403, "FABRIC_PURCHASE_ORDERS_SENSITIVE_ACCESS_REQUIRED", "Only a Fabric API administrator who can read Purchase Orders' sensitive fields can issue a token that reads them.");
    }
    if (scopes.includes(FABRIC_SCOPES.salesOrders) && !may.salesOrders) {
      throw new ApiError(403, "FABRIC_SALES_ORDERS_ACCESS_REQUIRED", "Only a Fabric API administrator who can read Sales Orders can issue a token that reads them.");
    }
    if (scopes.includes(FABRIC_SCOPES.receivingReport) && !may.receivingReport) {
      throw new ApiError(403, "FABRIC_RECEIVING_REPORT_ACCESS_REQUIRED", "Only a Fabric API administrator who can read the Receiving Report can issue a token that reads it.");
    }
    if (scopes.includes(FABRIC_SCOPES.receivingReportSensitive) && !may.receivingReportSensitive) {
      throw new ApiError(403, "FABRIC_RECEIVING_REPORT_SENSITIVE_ACCESS_REQUIRED", "Only a Fabric API administrator who can read the Receiving Report's sensitive field can issue a token that reads it.");
    }
    if (scopes.includes(FABRIC_SCOPES.issuance) && !may.issuance) {
      throw new ApiError(403, "FABRIC_ISSUANCE_ACCESS_REQUIRED", "Only a Fabric API administrator who can read Issuance can issue a token that reads it.");
    }
    if (scopes.includes(FABRIC_SCOPES.issuanceSensitive) && !may.issuanceSensitive) {
      throw new ApiError(403, "FABRIC_ISSUANCE_SENSITIVE_ACCESS_REQUIRED", "Only a Fabric API administrator who can read Issuance's sensitive fields can issue a token that reads them.");
    }
    const actor = await this.tokens.ownerActor(sessionActor.userId);
    if (!actor) throw new ApiError(403, "FORBIDDEN", "Your JARC account can't manage API tokens.");
    const { maxActive } = this.tokens;
    if (await this.repos.apiTokens.countActive(actor.userId, now, { product: FABRIC_PRODUCT }) >= maxActive) throw conflict("TOKEN_LIMIT_REACHED", `You can have ${maxActive} active Fabric API tokens. Revoke one you no longer need.`);
    const { publicId, token, digest } = generateToken(this.tokens.key);
    const _id = new ObjectId();
    // sealed (sealedCopy): the encrypted copy for the owner, only while JARC_API_TOKEN_REVEAL_KEY is set ({} otherwise: the
    // document as before). It is part of what is inserted only: `doc`, described below, never carries it.
    const doc = { _id, publicId, digest, digestKeyId: keyIdOf(this.tokens.key), name, ...(description ? { description } : {}), ownerUserId: actor.userId, product: FABRIC_PRODUCT, boardIds: [], scopes, createdAt: now, expiresAt, revokedAt: null, lastUsedAt: null, requestCount: 0 };
    const sealed = this.tokens.sealedCopy(_id, publicId, actor.userId, token);
    await this.tokens.connection.withTransaction(async (session) => {
      await this.repos.apiTokens.insert({ ...doc, ...sealed }, { session });
      await this.repos.apiTokens.appendAudit({ action: "token.created", tokenId: doc._id, ownerUserId: actor.userId, actorUserId: actor.userId, actorName: actor.displayName, product: FABRIC_PRODUCT, at: now }, { session });
    });
    return { token: { ...(await this.describe(doc)), mine: true }, secret: token };
  }

  // Whether the owner may read Fabric data right now (and the sensitive fields; the customer ledger and its sensitive fields), from
  // the stored person; null when they can't use tokens at all.
  async ownerAccess(userId) {
    const owner = await this.tokens.ownerRecord(userId);
    if (!owner) return null;
    const identity = FabricTokenService.identityOf(owner.user);
    const read = Boolean(this.permissions.isReader(identity));
    const customerLedger = read && Boolean(this.permissions.isCustomerLedgerReader(identity));
    return { read, sensitive: read && Boolean(this.permissions.isSensitiveReader(identity)), customerLedger, customerLedgerSensitive: customerLedger && Boolean(this.permissions.isCustomerLedgerSensitiveReader(identity)), purchaseOrdersSensitive: read && Boolean(this.permissions.isPurchaseOrdersSensitiveReader(identity)), receivingReportSensitive: read && Boolean(this.permissions.isReceivingReportSensitiveReader(identity)), issuanceSensitive: read && Boolean(this.permissions.isIssuanceSensitiveReader(identity)) };
  }

  // Never the digest. status: revoked, expired, no_access (the owner can't read Fabric data now, or none of the token's datasets:
  // a customer-ledger-only token whose owner left the ledger list) or active. datasets, sensitive and customerLedgerSensitive are
  // what the scopes grant (at use, each also needs the owner's matching access then).
  async describe(doc, { people = null, owner } = {}) {
    const named = people || await this.tokens.peopleNamed([doc.ownerUserId, doc.revokedByUserId]);
    const access = owner === undefined ? await this.ownerAccess(doc.ownerUserId) : owner;
    const status = doc.revokedAt ? "revoked" : doc.expiresAt <= new Date() ? "expired" : access?.read && grantedDatasetsOf(doc.scopes, access).length ? "active" : "no_access";
    return {
      id: hex(doc._id), name: doc.name, description: doc.description || "", prefix: displayPrefix(doc.publicId), status, scopes: [...doc.scopes],
      datasets: fabricDatasetsOf(doc.scopes), sensitive: doc.scopes.includes(FABRIC_SCOPES.sensitive),
      customerLedgerSensitive: doc.scopes.includes(FABRIC_SCOPES.customerLedgerSensitive),
      // Only on a token that has the scope: the description of every earlier token stays exactly as it was.
      ...(doc.scopes.includes(FABRIC_SCOPES.purchaseOrdersSensitive) ? { purchaseOrdersSensitive: true } : {}),
      ...(doc.scopes.includes(FABRIC_SCOPES.receivingReportSensitive) ? { receivingReportSensitive: true } : {}),
      ...(doc.scopes.includes(FABRIC_SCOPES.issuanceSensitive) ? { issuanceSensitive: true } : {}),
      owner: { id: hex(doc.ownerUserId), name: named.get(hex(doc.ownerUserId)) ?? null },
      createdAt: iso(doc.createdAt), expiresAt: iso(doc.expiresAt), lastUsedAt: iso(doc.lastUsedAt), revokedAt: iso(doc.revokedAt),
      revokedBy: doc.revokedByUserId ? { id: hex(doc.revokedByUserId), name: named.get(hex(doc.revokedByUserId)) ?? null } : null,
      requestCount: doc.requestCount || 0
    };
  }

  // The Fabric tokens (only those) this session may manage, newest first: everyone's with oversight, otherwise its own. Each has
  // mine (whether this session owns it). The route answers { tokens, scope: "all" | "own" }.
  async list(sessionActor) {
    this.requireAdmin(sessionActor);
    const docs = this.hasOversight(sessionActor)
      ? await this.repos.apiTokens.listAll({ product: FABRIC_PRODUCT })
      : await this.repos.apiTokens.listForOwner(sessionActor.userId, { limit: 500, product: FABRIC_PRODUCT });
    await this.tokens.dropOwnRevokedCopies(sessionActor.userId, docs);
    const people = await this.tokens.peopleNamed(docs.flatMap((d) => [d.ownerUserId, d.revokedByUserId]));
    const owners = new Map();
    await Promise.all([...new Set(docs.map((d) => hex(d.ownerUserId)))].map(async (id) => owners.set(id, await this.ownerAccess(new ObjectId(id)))));
    const me = hex(sessionActor.userId);
    return Promise.all(docs.map(async (doc) => ({ ...(await this.describe(doc, { people, owner: owners.get(hex(doc.ownerUserId)) ?? null })), mine: hex(doc.ownerUserId) === me })));
  }

  // A Fabric token this session may manage (its own, or any with oversight); whoever revokes it is recorded on it. Repeating it
  // changes nothing. Another person's token without oversight, an unknown ID and a board token's ID are the same 404 (nothing
  // tells them apart), decided before anything changes. A board token's ID is "doesn't exist" here (and a Fabric token's ID is
  // "doesn't exist" on the board routes).
  async revoke(sessionActor, tokenId) {
    this.requireAdmin(sessionActor);
    const now = new Date();
    if (!this.mayManage(sessionActor, await this.repos.apiTokens.findById(tokenId, { product: FABRIC_PRODUCT }))) throw new ApiError(404, "NOT_FOUND", "This token doesn't exist.");
    const revoked = await this.repos.apiTokens.revokeAny(tokenId, sessionActor.userId, now, { product: FABRIC_PRODUCT });
    if (revoked) await this.repos.apiTokens.appendAudit({ action: "token.revoked", tokenId, ownerUserId: revoked.ownerUserId, actorUserId: sessionActor.userId, actorName: sessionActor.displayName ?? null, product: FABRIC_PRODUCT, at: now });
    const doc = revoked || await this.repos.apiTokens.findById(tokenId, { product: FABRIC_PRODUCT });
    if (!doc) throw new ApiError(404, "NOT_FOUND", "This token doesn't exist.");
    if (!revoked && doc.revokedAt) await this.tokens.dropRevokedCopy(doc._id);
    return { token: { ...(await this.describe(doc)), mine: hex(doc.ownerUserId) === hex(sessionActor.userId) } };
  }

  // WHO MAY VIEW A FABRIC KEY: its own owner, and nobody else (owner decision 2026-12-17), oversight included. This one function
  // decides it for Fabric keys.
  mayViewSecret(sessionActor, doc) {
    return Boolean(doc && sessionActor?.userId && doc.ownerUserId && hex(doc.ownerUserId) === hex(sessionActor.userId));
  }
  // POST /fabric/api-tokens/:tokenId/secret → { available: true, secret } or { available: false, reason } (ApiTokenService
  // readSecret: the same answers, audit and checks as board keys). The caller is a Fabric API administrator (as every route
  // here) AND an eligible JARC owner now (owner decision 2026-12-17: ownership alone never bypasses the account restrictions.
  // Active, this tenant, not blocked: what creating a Fabric key asks through ownerActor; 403 FORBIDDEN otherwise).
  // 404 NOT_FOUND: unknown ID, a board token's ID, or another person's token without oversight (exactly as revoke).
  // 403 API_KEY_OWNER_ONLY: another person's token for someone with oversight, who already sees it in their list (audited:
  // auditViewRefused; a 404 never is).
  async viewSecret(sessionActor, tokenId) {
    this.requireAdmin(sessionActor);
    const owner = await this.tokens.requireOwner(sessionActor);
    const doc = await this.repos.apiTokens.findById(tokenId, { product: FABRIC_PRODUCT });
    if (!this.mayManage(sessionActor, doc)) throw new ApiError(404, "NOT_FOUND", "This token doesn't exist.");
    if (!this.mayViewSecret(sessionActor, doc)) {
      this.tokens.auditViewRefused(doc, sessionActor);
      throw new ApiError(403, "API_KEY_OWNER_ONLY", "Only the person who owns this API key can view it.");
    }
    return this.tokens.readSecret(doc, owner.actor, { product: FABRIC_PRODUCT });
  }
  get keysViewable() { return this.tokens.keysViewable; }

  // The newest audit entries about Fabric tokens only: about every token with oversight, otherwise only about this session's own
  // tokens (filtered in the query, so other people's entries are never read). Answers { items, scope: "all" | "own" }.
  async activity(sessionActor) {
    this.requireAdmin(sessionActor);
    const oversight = this.hasOversight(sessionActor);
    const entries = await this.tokens.activityEntries({ product: FABRIC_PRODUCT, ...(oversight ? { all: true } : { ownerUserId: sessionActor.userId }) });
    const tokens = new Map((await this.repos.apiTokens.findManyByIds([...new Set(entries.map((e) => hex(e.tokenId)).filter(Boolean))].map((id) => new ObjectId(id)))).map((t) => [hex(t._id), t]));
    const people = await this.tokens.peopleNamed(entries.flatMap((e) => [e.ownerUserId, e.actorUserId]));
    const person = (id, fallback = null) => (id ? { id: hex(id), name: people.get(hex(id)) ?? fallback } : null);
    return {
      scope: oversight ? "all" : "own",
      items: entries.map((e) => { const t = tokens.get(hex(e.tokenId)); return {
        action: e.action, at: iso(e.at), reason: e.reason || null,
        ...(e.count > 1 ? { count: e.count } : {}),
        token: e.tokenId ? { id: hex(e.tokenId), name: t?.name ?? null, prefix: t ? displayPrefix(t.publicId) : null } : null,
        actor: person(e.actorUserId, e.actorName || null), owner: person(e.ownerUserId)
      }; })
    };
  }

  // ---- Using a token (after tokens.verify and the rate limit): the scope, then the OWNER's Fabric access right now.
  // → { datasets, sensitive, customerLedgerSensitive }: datasets = a Set of the token's datasets its owner may read now ("sales",
  // "inventory", and "customerLedger" only while the owner is a ledger reader: otherwise it is dropped, so ledger paths answer 404
  // and the other datasets keep working; a token left with no dataset at all, i.e. a ledger-only token, is refused with 403
  // TOKEN_ACCESS_REVOKED, contract A8); sensitive = fabric.sensitive.read AND the owner is a sensitive reader now (sales and
  // inventory fields only); customerLedgerSensitive = the ledger is granted AND fabric.customerLedger.sensitive.read AND the owner
  // is on the ledger sensitive list now (ledger fields only). A token with no dataset scope (a board token, or anything else) is
  // refused; the data router refuses a dataset that isn't in the set.
  async authorize(doc) {
    const datasets = doc.product === FABRIC_PRODUCT ? fabricDatasetsOf(doc.scopes) : [];
    if (!datasets.length) throw new ApiError(403, "INSUFFICIENT_SCOPE", "This API token doesn't allow reading Fabric data.");
    const access = await this.ownerAccess(doc.ownerUserId);
    if (!access) { this.tokens.auditOnce(doc, "token.use_refused", "owner disabled"); throw new ApiError(403, "TOKEN_OWNER_DISABLED", "The person who created this API token can no longer use JARC."); }
    if (!access.read) { this.tokens.auditOnce(doc, "token.use_refused", "owner lost access"); throw new ApiError(403, "TOKEN_ACCESS_REVOKED", "The person who created this API token can no longer read Fabric data."); }
    const granted = grantedDatasetsOf(doc.scopes, access);
    // Audited only when the request is refused (a ledger-only token): a mixed token keeps being served for its other datasets, so
    // "Request refused" would be wrong there (P12 review NIT-3); its ledger paths answer 404.
    if (!granted.length) this.tokens.auditOnce(doc, "token.use_refused", "owner lost customer ledger access");
    if (!granted.length) throw new ApiError(403, "TOKEN_ACCESS_REVOKED", "The person who created this API token can no longer read the Fabric data it was given.");
    const customerLedgerSensitive = granted.includes("customerLedger") && doc.scopes.includes(FABRIC_SCOPES.customerLedgerSensitive) && access.customerLedgerSensitive === true;
    // Purchase Orders' sensitive fields: the dataset is granted AND the token has fabric.purchaseOrders.sensitive.read AND its
    // owner is on FABRIC_PURCHASE_ORDERS_SENSITIVE_OIDS now. fabric.sensitive.read and the ledger scope never count.
    const purchaseOrdersSensitive = granted.includes("purchaseOrders") && doc.scopes.includes(FABRIC_SCOPES.purchaseOrdersSensitive) && access.purchaseOrdersSensitive === true;
    // The Receiving Report's sensitive field likewise: its dataset, its own sensitive scope and its owner on its own list now.
    const receivingReportSensitive = granted.includes("receivingReport") && doc.scopes.includes(FABRIC_SCOPES.receivingReportSensitive) && access.receivingReportSensitive === true;
    // Issuance's sensitive fields likewise: its dataset, its own sensitive scope and its owner on its own list now.
    const issuanceSensitive = granted.includes("issuance") && doc.scopes.includes(FABRIC_SCOPES.issuanceSensitive) && access.issuanceSensitive === true;
    return { datasets: new Set(granted), sensitive: doc.scopes.includes(FABRIC_SCOPES.sensitive) && access.sensitive === true, customerLedgerSensitive, purchaseOrdersSensitive, receivingReportSensitive, issuanceSensitive };
  }
}

module.exports = { ApiTokenService, FabricTokenService, SCOPES, READ_WRITE_SCOPES, WRITE_SCOPE, WRITE_OPERATIONS, WRITER_ROLE, accessOf, isWriteKey, FABRIC_SCOPES, FABRIC_DATASET_SCOPES, LIMITS, ISSUER_ROLE, addUtcYears, latestExpiry, workspacesOf };
