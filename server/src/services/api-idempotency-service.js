// Idempotency-Key for external API record creates (POST /api/v1/external/boards/:boardId/records).
//
// RETENTION AND RETRY (for the Developer Center docs and server/README.md):
// - Every create sends an Idempotency-Key header: 1–128 characters, letters, digits and . _ : - only. Use a new random value
//   (a UUID, for example) for each new record, and send the SAME key again only when retrying that same request.
// - JARC remembers a key for 24 hours after its first use, per API key. Within that time, sending the same key with the same
//   board and the same body never creates a second record: it answers 200 with the record created the first time (header
//   Idempotency-Replayed: true) as it is stored now, even if it was edited or archived since. If that record has since been
//   deleted, the answer is 409 IDEMPOTENCY_KEY_REUSED (reason record_deleted: decide whether to create it again; if so,
//   with a new key).
// - The same key with a different body or board: 409 IDEMPOTENCY_KEY_REUSED. Nothing is written. If that was a retry of an
//   earlier create, reconcile before using a new key.
// - While the first request with a key is still running: 409 IDEMPOTENCY_IN_PROGRESS with Retry-After: 2. Retry the same
//   request with the same key after Retry-After seconds; NEVER switch keys on IN_PROGRESS or on a network error. A request that
//   stopped part-way (timeout, lost connection, server restart) is safe to retry with the same key: after at most 30 seconds the
//   retry either returns the record that was created or creates it, never both.
// - Every retry is authorized again first (a revoked or expired key, or an owner without MEMBER access, is refused before any
//   replay). An existing reservation is then answered BEFORE the body is checked against the board as it is now (preflight), so a
//   column or option removed in between never turns a retry into a 400.
// - A create refused as invalid (400, 403, 404 …) on its FIRST attempt leaves no reservation: fix the request and send it with a
//   NEW key (the same key with the same invalid body is simply refused again). A RETRY refused that way may follow an earlier
//   attempt (timed out, lost) that could still have created the record: its reservation is kept, so the same key keeps answering
//   for that attempt. Never move to a new key automatically: a person or the caller's own system decides, after reconciling,
//   and uses a new key only once it knows the earlier attempt created nothing.
// - After 24 hours the key is forgotten, and the same key would create a new record. Retry with the same key only while the
//   caller knows the key's first-use time and is sure it is inside those 24 hours. After that, or when the first-use time is
//   unknown, reconcile the original outcome before any further create, even with the same key. A client reference in a record's
//   column helps locate it but is not enforced as unique by JARC; an incomplete or failed lookup must never trigger a create.
//   Callers' rules: site/assets/ApiTokenDocs.js (idempotency section).
//
// Mechanism (02-WRITE-API-DESIGN.md §4; no cross-collection transaction): the reservation (apiIdempotencyKeys, unique on
// { tokenId, key }) pre-assigns the record's _id, and the record is inserted with that _id, so MongoDB's _id uniqueness is the
// final guard against a second record for one key, across concurrent requests and restarts.
//   1. insert the reservation (state "pending"). Duplicate key → read it: different payloadHash/boardId → 409 REUSED; "done" →
//      replay; "pending" → its record exists → mark done, replay; else lease younger than 30 s → 409 IN_PROGRESS; else (stale:
//      a crash or an uncertain outcome) take it over with a conditional update on the updatedAt seen, and create.
//   2. create(recordId) through the normal record path; duplicate _id → it was created already → replay.
//   3. mark done (state, status 201). If that fails, the next retry recovers through step 1 (the record exists → replay).
//   4. a client error (4xx) from create and no record written → the reservation is deleted, but only by the request that
//      inserted it and only while nobody has taken it over; a taken-over reservation is never deleted (one key, one recordId).
const crypto = require("crypto");
const { ObjectId } = require("mongodb");
const { ApiError } = require("../middleware/errors");

const KEY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const LEASE_MS = 30 * 1000;
const RETENTION_MS = 24 * 60 * 60 * 1000;
const RETRY_AFTER_SECONDS = 2;
const RETRY_GUIDANCE = "Retry the same request with the same Idempotency-Key after Retry-After seconds; do not use a new key.";
const OPERATION = "record.create";
const DUPLICATE_KEY = new Set([11000, 11001]);
const isDuplicate = (error) => DUPLICATE_KEY.has(error?.code);
const isClientError = (error) => Number.isInteger(error?.status) && error.status >= 400 && error.status < 500;

// Canonical JSON: object keys sorted at every depth, array order kept, undefined members left out (as JSON.stringify does).
function canonicalJson(value) {
  if (value === null || typeof value !== "object") return value === undefined ? "null" : JSON.stringify(value);
  if (typeof value.toJSON === "function") return canonicalJson(value.toJSON());
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined || typeof v === "function" ? "null" : canonicalJson(v))).join(",")}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined && typeof value[k] !== "function").sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}
const payloadHash = (payload) => crypto.createHash("sha256").update(canonicalJson(payload ?? null)).digest("hex");

// Missing → 400 IDEMPOTENCY_KEY_REQUIRED; present but not 1–128 of [A-Za-z0-9._:-] → 400 VALIDATION_ERROR. Returns the key.
function checkKey(key) {
  if (key === undefined || key === null || key === "") throw new ApiError(400, "IDEMPOTENCY_KEY_REQUIRED", "Send an Idempotency-Key header with each create (1–128 letters, digits, '.', '_', ':' or '-').");
  if (typeof key !== "string" || !KEY_PATTERN.test(key)) throw new ApiError(400, "VALIDATION_ERROR", "The Idempotency-Key must be 1–128 letters, digits, '.', '_', ':' or '-'.", { field: "Idempotency-Key" });
  return key;
}

const REUSED_MESSAGE = "This Idempotency-Key was already used with a different request. Use a new key for a new record. If this was a retry of an earlier create, reconcile before using a new key.";
const GONE_MESSAGE = "The record created with this Idempotency-Key no longer exists (it was deleted). Decide whether to create it again; if so, use a new key.";
const reused = () => new ApiError(409, "IDEMPOTENCY_KEY_REUSED", REUSED_MESSAGE);
const gone = () => new ApiError(409, "IDEMPOTENCY_KEY_REUSED", GONE_MESSAGE, { reason: "record_deleted" });
// The route sets the Retry-After header from error.retryAfter.
function inProgress() {
  const error = new ApiError(409, "IDEMPOTENCY_IN_PROGRESS", `A request with this Idempotency-Key is still being processed. ${RETRY_GUIDANCE}`, { retryAfterSeconds: RETRY_AFTER_SECONDS });
  error.retryAfter = RETRY_AFTER_SECONDS;
  return error;
}

class ApiIdempotencyService {
  // now: injectable clock (tests).
  constructor({ repos, logger = console, now = () => new Date() }) { Object.assign(this, { repos, logger, now }); }

  // tokenId, boardId: ObjectIds. key: the Idempotency-Key header as received. payload: the validated request body.
  // create: async (recordId: ObjectId) => record document, which must insert the record with _id = recordId.
  // → { replayed: false, record } (created now) | { replayed: true, record } (created before); otherwise throws ApiError.
  async runCreate({ tokenId, key, boardId, payload }, create) {
    checkKey(key);
    if (!(tokenId instanceof ObjectId) || !(boardId instanceof ObjectId)) throw new TypeError("tokenId and boardId must be ObjectIds.");
    if (typeof create !== "function") throw new TypeError("create must be a function.");
    const hash = payloadHash(payload);
    // A second pass only when the reservation that blocked the insert vanished in between (expired or released).
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const now = this.now();
      const reservation = { _id: new ObjectId(), tokenId, key, boardId, operation: OPERATION, payloadHash: hash, recordId: new ObjectId(), state: "pending", status: null, createdAt: now, updatedAt: now, expiresAt: new Date(now.getTime() + RETENTION_MS) };
      let reserved = true;
      try { await this.repos.apiIdempotency.insert(reservation); } catch (error) { if (!isDuplicate(error)) throw error; reserved = false; }
      if (reserved) return this.execute(reservation, create, { fresh: true });
      const existing = await this.repos.apiIdempotency.findByTokenKey(tokenId, key);
      if (existing) return this.resolve(existing, { hash, boardId }, create);
    }
    throw inProgress();
  }

  // An EXISTING reservation for (tokenId, key), answered after authorization and BEFORE the request's values are checked against
  // the board as it is now: a column or option removed since the first attempt must never turn a retry into a 400 (which would
  // lead the client to a new key and a duplicate record). A reservation is answered until MongoDB's TTL removes it.
  //   → null: no reservation (call runCreate; create() checks the values under the reservation, never before it).
  //   → { takeover: true }: this same request, pending, no record, lease expired. Call runCreate WITHOUT checking the values
  //     first: it takes the lease over and create() checks them; a 4xx from create() is answered but the taken-over
  //     reservation is NOT released (the earlier attempt may still write its record under it).
  //   → { replayed: true, record }: this same request, done; or pending with its record already written (marked done now).
  //   throws 409 IDEMPOTENCY_KEY_REUSED (another payload or board, or its record was deleted), or 409 IDEMPOTENCY_IN_PROGRESS
  //   (pending, no record, lease still running; error.retryAfter in seconds).
  async preflight({ tokenId, key, boardId, payload }) {
    checkKey(key);
    if (!(tokenId instanceof ObjectId) || !(boardId instanceof ObjectId)) throw new TypeError("tokenId and boardId must be ObjectIds.");
    const existing = await this.repos.apiIdempotency.findByTokenKey(tokenId, key);
    if (!existing) return null;
    return (await this.settle(existing, { hash: payloadHash(payload), boardId })) || { takeover: true };
  }

  // The same request? Then everything short of a takeover: done → replay; pending with its record → mark done, replay; pending,
  // no record, lease running → IN_PROGRESS. → null when the lease has expired (the caller may take it over).
  async settle(existing, { hash, boardId }) {
    if (existing.operation !== OPERATION || existing.payloadHash !== hash || !existing.boardId?.equals?.(boardId)) throw reused();
    if (existing.state === "done") return this.replay(existing);
    const record = await this.repos.records.findById(existing.recordId);
    if (record) { await this.finish(existing); return { replayed: true, record }; }
    if (this.now().getTime() - existing.updatedAt.getTime() < LEASE_MS) throw inProgress();
    return null;
  }

  async resolve(existing, { hash, boardId }, create) {
    const settled = await this.settle(existing, { hash, boardId });
    if (settled) return settled;
    const now = this.now();
    // (settle() has already found the lease expired; takeOver is conditional on the updatedAt seen, so only one request wins.)
    if (!(await this.repos.apiIdempotency.takeOver(existing._id, existing.updatedAt, now))) throw inProgress();
    // A taken-over reservation is NEVER released (fresh: false): the earlier attempt may still insert its record late, under
    // this reservation's recordId, and a release would let a later retry reserve again with a new recordId (a second record).
    return this.execute({ ...existing, updatedAt: now }, create, { fresh: false });
  }

  // fresh: true only for the request that inserted this reservation itself. Only that request may release it after a client
  // error, and only while nobody has taken it over since (release is conditional on the updatedAt it set). One (tokenId, key)
  // therefore maps to one recordId for the reservation's whole life.
  async execute(reservation, create, { fresh = false } = {}) {
    let record;
    try {
      record = await create(reservation.recordId);
    } catch (error) {
      if (isDuplicate(error)) {
        const existing = await this.repos.records.findById(reservation.recordId);
        if (existing) { await this.finish(reservation); return { replayed: true, record: existing }; }
      }
      if (fresh && isClientError(error)) {
        // Never release a key whose record exists: a later request with it would get a new recordId (a second record).
        const written = await this.repos.records.findById(reservation.recordId).catch(() => undefined);
        if (written === null) await this.repos.apiIdempotency.release(reservation._id, reservation.updatedAt).catch((e) => this.logger.warn?.(`[api] idempotency release failed: ${e?.name || "Error"}`));
      }
      throw error;
    }
    // Invariant: the record carries the reservation's recordId (the _id guard depends on it). Anything else is a programming
    // error: the reservation stays pending, so no retry can reserve the key with another recordId.
    if (!(record?._id instanceof ObjectId) || !record._id.equals(reservation.recordId)) throw new Error("idempotency invariant: create() must insert the record with the reserved recordId.");
    await this.finish(reservation);
    return { replayed: false, record };
  }

  async replay(existing) {
    const record = await this.repos.records.findById(existing.recordId);
    if (!record) throw gone();
    return { replayed: true, record };
  }

  // Failure is tolerated: the record exists, so the next retry with this key finds it and replays.
  async finish(reservation) {
    try { await this.repos.apiIdempotency.markDone(reservation._id, 201, this.now()); } catch (error) { this.logger.warn?.(`[api] idempotency mark-done failed: ${error?.name || "Error"}`); }
  }
}

module.exports = { ApiIdempotencyService, canonicalJson, payloadHash, checkKey, KEY_PATTERN, LEASE_MS, RETENTION_MS, RETRY_AFTER_SECONDS, RETRY_GUIDANCE, REUSED_MESSAGE, GONE_MESSAGE };
