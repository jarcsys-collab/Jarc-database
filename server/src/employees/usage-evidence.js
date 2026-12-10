// Employee Management P4-1, S0 inventory evidence (EM plan 24-P4-A4 §2 sections B and E): the bounded, read-only reads the
// inventory needs beyond the P2 index. Read only when an Employee Management administrator opens the inventory, never on a
// timer, and at most once per JARC access index state (jarc-access.js evidence(): the index's 60 s TTL).
//   B  usage      activities since USAGE_DAYS ago, grouped by (workspace, actor): ONE aggregate on the "created" index range,
//                 at most GROUP_CAP groups; boards grouped by (workspace, creator): ONE aggregate over boards (≤ 5000 today).
//   C  creators   workspaces' createdBy (projected, ≤ WORKSPACE_CAP): "creator still registered and active".
//   E  API keys   ACTIVE keys (not revoked, not expired), projected (never the digest or public ID), at most TOKEN_CAP.
// Each read has maxTimeMS and never throws: a failed or timed-out part is { available: false } and the rest still answers.
// Nothing here is serialised as is: role-based-inventory.js turns it into counts per person and workspace (no IDs).
const { describe } = require("./errors");

const USAGE_DAYS = 90;
const GROUP_CAP = 20000;
const TOKEN_CAP = 1000;
const MAX_TIME_MS = 5000;
const WORKSPACE_CAP = 1000;
const DAY = 24 * 60 * 60 * 1000;

const hex = (id) => (id === null || id === undefined ? null : typeof id.toHexString === "function" ? id.toHexString() : String(id));
const collectionOf = (repo, name) => (repo && repo[name] && typeof repo[name].aggregate === "function" ? repo[name] : null);

// → Map "workspaceKey|userKey" → count, or null when the read failed / isn't available.
async function grouped(collection, match, userField, { logger, label, maxTimeMS }) {
  if (!collection) return null;
  try {
    const rows = await collection.aggregate([
      ...(match ? [{ $match: match }] : []),
      { $group: { _id: { w: "$workspaceId", u: `$${userField}` }, n: { $sum: 1 } } },
      { $limit: GROUP_CAP + 1 }
    ], { maxTimeMS, allowDiskUse: false }).toArray();
    const out = new Map();
    for (const r of rows.slice(0, GROUP_CAP)) {
      const w = hex(r._id?.w), u = hex(r._id?.u);
      if (w && u) out.set(`${w}|${u}`, (out.get(`${w}|${u}`) || 0) + (Number(r.n) || 0));
    }
    return { counts: out, truncated: rows.length > GROUP_CAP };
  } catch (error) {
    logger.warn?.(`[employees] S0 inventory ${label} read failed: ${describe(error)}`);
    return null;
  }
}

async function activeTokens(repo, now, { logger, maxTimeMS }) {
  const tokens = repo && repo.tokens && typeof repo.tokens.find === "function" ? repo.tokens : null;
  if (!tokens) return null;
  try {
    const rows = await tokens.find({ revokedAt: null, expiresAt: { $gt: now } }, {
      projection: { _id: 0, name: 1, ownerUserId: 1, workspaceId: 1, workspaceIds: 1, boardIds: 1, scopes: 1, product: 1, lastUsedAt: 1, requestCount: 1, expiresAt: 1 },
      sort: { createdAt: -1 }, limit: TOKEN_CAP + 1, maxTimeMS
    }).toArray();
    return { items: rows.slice(0, TOKEN_CAP), truncated: rows.length > TOKEN_CAP };
  } catch (error) {
    logger.warn?.(`[employees] S0 inventory API key read failed: ${describe(error)}`);
    return null;
  }
}

async function workspaceCreators(repo, { logger, maxTimeMS }) {
  const collection = repo && repo.collection && typeof repo.collection.find === "function" ? repo.collection : null;
  if (!collection) return null;
  try {
    const rows = await collection.find({}, { projection: { _id: 1, createdBy: 1 }, limit: WORKSPACE_CAP, maxTimeMS }).toArray();
    return new Map(rows.map((w) => [hex(w._id), hex(w.createdBy)]));
  } catch (error) {
    logger.warn?.(`[employees] S0 inventory workspace creator read failed: ${describe(error)}`);
    return null;
  }
}

// repos: dataLayer.repos (activities, boards, apiTokens; any may be missing: that part is unavailable). now: Date.
async function loadEvidence(repos, { now, logger = console, maxTimeMS = MAX_TIME_MS } = {}) {
  const since = new Date(now.getTime() - USAGE_DAYS * DAY);
  const [activity, boards, tokens, creators] = await Promise.all([
    grouped(collectionOf(repos?.activities, "collection"), { createdAt: { $gte: since } }, "actorUserId", { logger, label: "activity", maxTimeMS }),
    grouped(collectionOf(repos?.boards, "collection"), null, "createdBy", { logger, label: "boards", maxTimeMS }),
    activeTokens(repos?.apiTokens, now, { logger, maxTimeMS }),
    workspaceCreators(repos?.workspaces, { logger, maxTimeMS })
  ]);
  return Object.freeze({ at: now, since, usageDays: USAGE_DAYS, activity, boards, tokens, creators });
}

module.exports = { loadEvidence, USAGE_DAYS, GROUP_CAP, TOKEN_CAP, MAX_TIME_MS };
