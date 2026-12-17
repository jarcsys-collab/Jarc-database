// JARC API tokens: the encrypted copy of a key that lets its OWNER see it again (services/api-token-service.js readSecret).
// Pure, with no database or application imports. Nothing here logs anything, and nothing here throws with a key or a token in
// the message: openToken answers null for anything it can't open.
//
//   key      JARC_API_TOKEN_REVEAL_KEY: 32 random bytes of its own. Never JARC_API_TOKEN_KEY (the digest key) and never derived
//            from it: the digest key alone must stay unable to turn the database back into working tokens.
//   cipher   AES-256-GCM, a fresh random 96-bit IV for every copy, 128-bit tag (the format of integrations/monday/secrets.js:
//            { v, iv, tag, data } in base64, plus keyId).
//   bound    to its document AND its owner: the additional authenticated data names the version, the token document's _id, its
//            publicId and its ownerUserId, so a copy moved to another document, a document whose owner field was changed to
//            someone else, or another field's bytes put here fails authentication instead of opening.
//   stored   { v: 1, keyId, iv, tag, data } in the token document's optional `sealedSecret` field. keyId: the first 8 hex
//            characters of SHA-256(reveal key), as auth/api-token.js keyIdOf: it identifies which key made a copy (current or
//            JARC_API_TOKEN_REVEAL_KEY_PREVIOUS) and can't be reversed.
const crypto = require("crypto");

const SEAL_VERSION = 1;
const SEALED_FIELD = "sealedSecret";
const keyIdOf = (key) => crypto.createHash("sha256").update(key).digest("hex").slice(0, 8);
const idText = (id) => (id && typeof id.toHexString === "function" ? id.toHexString() : String(id));
const aadOf = (tokenId, publicId, ownerUserId) => Buffer.from(`jarc-api-token-seal:v${SEAL_VERSION}:${idText(tokenId)}:${publicId}:${idText(ownerUserId)}`, "utf8");
const isKey = (key) => Buffer.isBuffer(key) && key.length === 32;

// → the object to store. key: the 32-byte reveal key; tokenId: the document's _id; publicId: its publicId; ownerUserId: its
// owner; token: the full key.
function sealToken(key, { tokenId, publicId, ownerUserId, token }) {
  if (!isKey(key)) throw new Error("Sealing an API token needs a 32-byte key.");
  if (!tokenId || !ownerUserId || typeof publicId !== "string" || !publicId || typeof token !== "string" || !token) throw new Error("Sealing an API token needs its document ID, public ID, owner and value.");
  const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aadOf(tokenId, publicId, ownerUserId));
  const data = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return { v: SEAL_VERSION, keyId: keyIdOf(key), iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") };
}

// → the token text, or null: an unknown version or shape, no configured key with this copy's keyId, a changed copy, or a copy
// that belongs to another document or another owner. keys: the configured reveal keys (current first, then the previous one);
// nulls are skipped.
function openToken(keys, { tokenId, publicId, ownerUserId, sealed }) {
  try {
    if (!tokenId || !ownerUserId || !sealed || typeof sealed !== "object" || sealed.v !== SEAL_VERSION) return null;
    if (![sealed.keyId, sealed.iv, sealed.tag, sealed.data].every((part) => typeof part === "string" && part.length > 0 && part.length < 1024)) return null;
    const key = (Array.isArray(keys) ? keys : []).find((k) => isKey(k) && keyIdOf(k) === sealed.keyId);
    if (!key) return null;
    const iv = Buffer.from(sealed.iv, "base64"), tag = Buffer.from(sealed.tag, "base64");
    if (iv.length !== 12 || tag.length !== 16) return null;
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
    decipher.setAAD(aadOf(tokenId, publicId, ownerUserId));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(Buffer.from(sealed.data, "base64")), decipher.final()]).toString("utf8");
  } catch { return null; }
}

module.exports = { sealToken, openToken, sealKeyIdOf: keyIdOf, SEALED_FIELD, SEAL_VERSION };
