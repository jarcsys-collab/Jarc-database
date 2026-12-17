// apiTokens and apiTokenAudit collections. A token document holds its public ID and keyed digest, never the token itself in
// clear (auth/api-token.js); while JARC_API_TOKEN_REVEAL_KEY is set, a new or rotated token also holds an ENCRYPTED copy of
// itself for its owner (sealedSecret, see THE SEALED COPY below). Revoked and expired tokens are kept as the record of what
// existed. Audit entries hold IDs, the action and a short reason; never token values, cookies, IP addresses or request
// contents. Lifecycle entries stay; entries about failed or refused use expire after 90 days (they can be frequent).
const { COLLECTIONS } = require("../../db/bootstrap");
const { SEALED_FIELD } = require("../../auth/api-token-seal");

// api_token.write.*: only REFUSED writes through the external API are recorded now (api_token.write.refused, at most one per key
// and reason in 10 minutes, like other refusals; kept 90 days like the security entries). Successful writes add no entry (review
// M1): the record's own Activity keeps the change (with "via API key"), and the key's requestCount / lastUsedAt its use. The
// record_created / record_updated / record_archived actions stay listed so entries written by an earlier build still read.
const WRITE_AUDIT_ACTIONS = Object.freeze(["api_token.write.record_created", "api_token.write.record_updated", "api_token.write.record_archived", "api_token.write.refused"]);
// token.rehashed: a token presented with its right secret whose stored digest was made with JARC_API_TOKEN_KEY_PREVIOUS was
// re-stored under the current key (key rotation; no secret, digest or key in the entry). A lifecycle entry: kept.
// token.secret_viewed: the key's owner opened its details and was shown the key (services/api-token-service.js readSecret). Who,
// which key and when; never the key, its sealed copy or its digest. A lifecycle entry: kept. EVERY view is stored; API Activity
// reads them with their own budget and shows repeated views as one row with a count (listAudit actions / exceptActions).
// token.secret_view_refused: someone who lists another person's key (an API administrator, Fabric oversight) asked to view it
// and got 403 API_KEY_OWNER_ONLY. Who and which key; at most one per person and key in 10 minutes; kept 90 days like the
// other refusals. Never written for a 404.
const VIEW_ACTION = "token.secret_viewed", VIEW_REFUSED_ACTION = "token.secret_view_refused";
const AUDIT_ACTIONS = Object.freeze(["token.created", "token.rotated", "token.revoked", "token.rehashed", VIEW_ACTION, "token.auth_failed", "token.use_refused", "token.rate_limited", VIEW_REFUSED_ACTION, ...WRITE_AUDIT_ACTIONS]);
const SECURITY_ACTIONS = new Set(["token.auth_failed", "token.use_refused", "token.rate_limited", VIEW_REFUSED_ACTION, ...WRITE_AUDIT_ACTIONS]);
// Issuance entries (created, rotated) of board keys record the scopes issued: exactly one of these lists, and its access.
const ISSUED_SCOPES = Object.freeze({ read: Object.freeze(["read"]), read_write: Object.freeze(["read", "records.write"]) });
const issuedScopes = (scopes) => Object.values(ISSUED_SCOPES).find((list) => Array.isArray(scopes) && scopes.length === list.length && list.every((s, i) => scopes[i] === s)) || null;
const SECURITY_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
// PRODUCTS. Board tokens (every token issued before Fabric Data) have no product field; Fabric Data tokens have product: "fabric"
// (services/api-token-service.js FabricTokenService). Lists, counts, lookups by ID, revoke and rotate are limited to one product,
// the board one by default, so the board token screens and routes behave exactly as before and never see a Fabric token, and the
// Fabric screens see only Fabric tokens. Audit entries about a Fabric token carry product: "fabric" in the same way. Existing
// documents need no migration: a missing product is a board token.
const FABRIC = "fabric";
const ofProduct = (product) => (product === FABRIC ? { product: FABRIC } : { product: { $ne: FABRIC } });
// THE SEALED COPY (sealedSecret, auth/api-token-seal.js): an optional field on tokens created or rotated while
// JARC_API_TOKEN_REVEAL_KEY is set: the key itself, encrypted (AES-256-GCM), so its owner can see it again. It never leaves
// this file except through findSealedForOwner: every other read drops it (bare), so lists, details, verification, rotation,
// revocation, activity and anything built on them never carry it. Revoking a token deletes it in the same update.
// It is dropped here in JavaScript, not by a projection: the reads keep the exact queries they had (and the test database
// answers an exclusion-only projection with the _id alone), so the copy does travel from the database to this process.
// A copy left on a REVOKED document (a revoke performed by a build that didn't know the field, during a rollback) is deleted
// when its OWNER next lists their own keys (dropSealedOfRevokedOwnedBy: every time the owner opens API Keys or Fabric → API
// Management), or when anyone revokes it again or its owner asks for it (dropSealedOfRevoked). There is no start-up sweep and
// no bulk cleanup: for an owner who never opens those pages again (someone who has left, for example) the copy stays at rest,
// as ciphertext of a key that no longer works, readable only with the reveal key, until a separately approved cleanup.
const bare = (doc) => {
  if (!doc || typeof doc !== "object" || !(SEALED_FIELD in doc)) return doc;
  const { [SEALED_FIELD]: sealed, ...rest } = doc;
  return rest;
};
const bareAll = (docs) => docs.map(bare);
const dropSealed = Object.freeze({ [SEALED_FIELD]: "" });

class ApiTokenRepository {
  constructor(db) { this.tokens = db.collection(COLLECTIONS.apiTokens); this.audit = db.collection(COLLECTIONS.apiTokenAudit); }

  async insert(doc, { session } = {}) { await this.tokens.insertOne(doc, { session }); return doc; }
  // Shared by both products: verifying a presented token. Each API then refuses the other product's tokens by their scopes.
  findByPublicId(publicId) { return this.tokens.findOne({ publicId }).then(bare); }
  findOwned(id, ownerUserId, { product } = {}) { return this.tokens.findOne({ _id: id, ownerUserId, ...ofProduct(product) }).then(bare); }
  // The ONLY read that returns the sealed copy: one token, of one product, and only when it is this person's (the owner is part
  // of the query, so another person's sealed copy is never loaded at all). Null otherwise.
  findSealedForOwner(id, ownerUserId, { product } = {}) {
    if (!id || !ownerUserId) return Promise.resolve(null);
    return this.tokens.findOne({ _id: id, ownerUserId, ...ofProduct(product) });
  }
  listForOwner(ownerUserId, { limit = 100, product } = {}) { return this.tokens.find({ ownerUserId, ...ofProduct(product) }, { sort: { createdAt: -1, _id: -1 }, limit }).toArray().then(bareAll); }
  // Read-only, bounded: one owner's ACTIVE tokens of one product (not revoked, not expired), only the fields a revoke needs.
  // Used by Employee Management P3 when a person's JARC access is revoked (inside its transaction).
  listActiveForOwner(ownerUserId, now, { limit = 5000, product, session } = {}) {
    return this.tokens.find({ ownerUserId, revokedAt: null, expiresAt: { $gt: now }, ...ofProduct(product) }, { sort: { _id: 1 }, limit, projection: { _id: 1, ownerUserId: 1, revokedAt: 1, expiresAt: 1, workspaceId: 1, workspaceIds: 1, product: 1 }, session }).toArray();
  }
  countActive(ownerUserId, now, { product } = {}) { return this.tokens.countDocuments({ ownerUserId, revokedAt: null, expiresAt: { $gt: now }, ...ofProduct(product) }); }
  // Any owner's tokens, newest first (API administrators). The service describes them field by field and never returns the digest.
  findById(id, { product } = {}) { return this.tokens.findOne({ _id: id, ...ofProduct(product) }).then(bare); }
  listAll({ limit = 500, product } = {}) { return this.tokens.find(ofProduct(product), { sort: { createdAt: -1, _id: -1 }, limit }).toArray().then(bareAll); }
  findManyByIds(ids) { return ids.length ? this.tokens.find({ _id: { $in: ids } }).toArray().then(bareAll) : Promise.resolve([]); }

  // Null when it was already revoked or isn't this person's. The sealed copy (if any) is deleted in the same update.
  revoke(id, ownerUserId, now, { session, product } = {}) {
    return this.tokens.findOneAndUpdate({ _id: id, ownerUserId, revokedAt: null, ...ofProduct(product) }, { $set: { revokedAt: now }, $unset: dropSealed }, { returnDocument: "after", session }).then(bare);
  }
  // Any owner's token, by an API administrator, who is recorded on it. Null when it was already revoked or doesn't exist.
  // The sealed copy (if any) is deleted in the same update: a revoked key's value is never needed again.
  revokeAny(id, byUserId, now, { session, product } = {}) {
    return this.tokens.findOneAndUpdate({ _id: id, revokedAt: null, ...ofProduct(product) }, { $set: { revokedAt: now, revokedByUserId: byUserId }, $unset: dropSealed }, { returnDocument: "after", session }).then(bare);
  }
  // Deletes the sealed copy still on ONE revoked token (never on a live one: revokedAt must be set). True when a copy was removed.
  async dropSealedOfRevoked(id) {
    if (!id) return false;
    const result = await this.tokens.updateOne({ _id: id, revokedAt: { $ne: null }, [SEALED_FIELD]: { $exists: true } }, { $unset: dropSealed });
    return result.modifiedCount === 1;
  }
  // The same for every REVOKED token of one owner, in one statement (their board keys and Fabric keys alike). Live and expired
  // tokens never match (revokedAt must be set), and another owner's never do. Answers how many copies were removed.
  async dropSealedOfRevokedOwnedBy(ownerUserId) {
    if (!ownerUserId) return 0;
    const result = await this.tokens.updateMany({ ownerUserId, revokedAt: { $ne: null }, [SEALED_FIELD]: { $exists: true } }, { $unset: dropSealed });
    return result.modifiedCount || 0;
  }
  // The newest audit entries, for API Activity. They hold IDs, the action and a short reason only. ownerUserId: only entries about
  // that person's tokens (a Fabric API administrator without oversight sees only their own).
  // all: true is required to read every owner's entries, so a missing owner can never widen the result.
  // actions: only these actions; exceptActions: every action but these (neither: every action, the query as before).
  listAudit({ limit = 200, product, ownerUserId, all = false, actions = null, exceptActions = null } = {}) {
    if (!all && !ownerUserId) throw new Error("listAudit needs ownerUserId, or all: true.");
    const byAction = Array.isArray(actions) ? { action: { $in: actions } } : Array.isArray(exceptActions) ? { action: { $nin: exceptActions } } : {};
    return this.audit.find({ ...ofProduct(product), ...(all ? {} : { ownerUserId }), ...byAction }, { sort: { at: -1, _id: -1 }, limit }).toArray();
  }

  // Marks a token as replaced, once only. Null when it was revoked or rotated meanwhile. Board tokens only (Fabric tokens aren't rotated).
  // A rotation that ends the old token at once (set.revokedAt) deletes its sealed copy in the same update, as a revoke does.
  markRotated(id, ownerUserId, set, { session } = {}) {
    return this.tokens.findOneAndUpdate({ _id: id, ownerUserId, revokedAt: null, rotatedToId: null, ...ofProduct() }, { $set: set, ...(set?.revokedAt ? { $unset: dropSealed } : {}) }, { returnDocument: "after", session }).then(bare);
  }

  // Key rotation: replaces a digest made with the previous key by the current key's digest, only while the stored digest is still
  // the old one (so concurrent requests re-hash once) and the token is not revoked (a revoke racing the request wins). True when
  // this call changed it.
  async rehashDigest(id, oldDigest, newDigest, digestKeyId) {
    const result = await this.tokens.updateOne({ _id: id, digest: oldDigest, revokedAt: null }, { $set: { digest: newDigest, digestKeyId } });
    return result.modifiedCount === 1;
  }

  async recordUse(id, at, requests) { await this.tokens.updateOne({ _id: id }, { $set: { lastUsedAt: at }, $inc: { requestCount: requests } }); }

  // workspaceIds: only for a token covering several workspaces (workspaceId is then the first of them).
  // product: "fabric" for an entry about a Fabric token; a board token's entry is stored exactly as before.
  // boardId / recordId: only on api_token.write.* entries (the board and record written). scopes: issuance entries only.
  async appendAudit({ action, tokenId = null, ownerUserId = null, actorUserId = null, actorName = null, workspaceId = null, workspaceIds = null, reason = null, at = new Date(), product = null, boardId = null, recordId = null, scopes = null }, { session } = {}) {
    if (!AUDIT_ACTIONS.includes(action)) throw new TypeError(`Unknown API token audit action: ${action}`);
    const issued = product !== FABRIC && (action === "token.created" || action === "token.rotated") ? issuedScopes(scopes) : null;
    const doc = { action, tokenId, ownerUserId, actorUserId, actorName, workspaceId, ...(Array.isArray(workspaceIds) && workspaceIds.length > 1 ? { workspaceIds } : {}), ...(reason ? { reason } : {}), ...(boardId ? { boardId } : {}), ...(recordId ? { recordId } : {}), ...(product === FABRIC ? { product: FABRIC } : {}), ...(issued ? { scopes: [...issued], access: issued.length > 1 ? "read_write" : "read" } : {}), at, ...(SECURITY_ACTIONS.has(action) ? { expiresAt: new Date(at.getTime() + SECURITY_RETENTION_MS) } : {}) };
    await this.audit.insertOne(doc, { session });
    return doc;
  }
}

module.exports = { ApiTokenRepository, AUDIT_ACTIONS, FABRIC_PRODUCT: FABRIC, VIEW_ACTION, VIEW_REFUSED_ACTION };
