// apiIdempotencyKeys collection: one reservation per (API token, Idempotency-Key) for external API record creates
// (services/api-idempotency-service.js). A reservation holds IDs, a SHA-256 of the request body and timestamps; never the
// body, the token or any record value. Indexes (db/bootstrap.js): unique { tokenId, key } "token_key_unique" and TTL
// { expiresAt } "expires_ttl" (expireAfterSeconds 0). Every write below is conditional on what the caller last saw.
const { COLLECTIONS } = require("../../db/bootstrap");

class ApiIdempotencyRepository {
  constructor(db) { this.collection = db.collection(COLLECTIONS.apiIdempotencyKeys); }

  // Throws the driver's duplicate-key error (code 11000) when the token already used this key.
  async insert(doc) { await this.collection.insertOne(doc); return doc; }

  findByTokenKey(tokenId, key) { return this.collection.findOne({ tokenId, key }); }

  // Stale takeover: only the request that still sees the same pending lease wins; true when it did.
  async takeOver(id, seenUpdatedAt, now) {
    const { modifiedCount } = await this.collection.updateOne({ _id: id, state: "pending", updatedAt: seenUpdatedAt }, { $set: { updatedAt: now } });
    return modifiedCount === 1;
  }

  async markDone(id, status, now) {
    const { modifiedCount } = await this.collection.updateOne({ _id: id, state: "pending" }, { $set: { state: "done", status, updatedAt: now } });
    return modifiedCount === 1;
  }

  // A client error before anything was written: the reservation goes, unless another request has taken it over since.
  async release(id, seenUpdatedAt) {
    const { deletedCount } = await this.collection.deleteOne({ _id: id, state: "pending", updatedAt: seenUpdatedAt });
    return deletedCount === 1;
  }
}

module.exports = { ApiIdempotencyRepository };
