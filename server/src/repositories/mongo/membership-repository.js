// workspaceMembers collection: who belongs to which workspace, with a per-workspace role. Roles are never global
// (the application-wide SYSTEM_ADMIN comes from an Entra app role in the access token, not from this collection).
const { COLLECTIONS } = require("../../db/bootstrap");
const { scopedId } = require("./base-repository");

const ROLES = Object.freeze(["WORKSPACE_ADMIN", "MEMBER", "VIEWER"]);
const STATUSES = Object.freeze(["active", "invited", "removed"]);

class MembershipRepository {
  constructor(db) { this.collection = db.collection(COLLECTIONS.workspaceMembers); }

  async add({ workspaceId, userId, role, status = "active", now }, { session } = {}) {
    if (!ROLES.includes(role) || !STATUSES.includes(status)) throw new TypeError("Unknown membership role or status.");
    const doc = { workspaceId, userId, role, status, createdAt: now, updatedAt: now };
    await this.collection.insertOne(doc, { session });
    return doc;
  }

  async insertMany(docs, { session } = {}) { if (docs.length) await this.collection.insertMany(docs, { session }); return docs.length; }

  findById(id, { session } = {}) { return this.collection.findOne({ _id: id }, { session }); }

  // The caller's active membership of one workspace, or null.
  findActive(workspaceId, userId) { return this.collection.findOne({ workspaceId, userId, status: "active" }); }

  // readPreference (optional): the live stream's access re-read pins "primary" (routes/events.js, plan 56 §12).
  listForUser(userId, { readPreference } = {}) { return this.collection.find({ userId, status: "active" }, { limit: 5000, ...(readPreference ? { readPreference } : {}) }).toArray(); }

  listByWorkspace(workspaceId) { return this.collection.find({ workspaceId }, { sort: { createdAt: 1 }, limit: 1000 }).toArray(); }

  // Employee Management P2 (employees/jarc-access.js, read-only): every active and invited membership in one bounded query,
  // only the fields the access index uses.
  listForAccessIndex() {
    return this.collection.find({ status: { $in: ["active", "invited"] } }, { sort: { _id: 1 }, limit: 5000, projection: { _id: 0, workspaceId: 1, userId: 1, role: 1, status: 1, createdAt: 1 } }).toArray();
  }

  countActiveAdmins(workspaceId, { session } = {}) { return this.collection.countDocuments({ workspaceId, role: "WORKSPACE_ADMIN", status: "active" }, { session }); }
  // P4-0 (usable last admin, services/membership-service.js): the active WORKSPACE_ADMIN rows of one workspace (row and user IDs
  // only), and one person's active WORKSPACE_ADMIN rows across workspaces, both inside the caller's transaction when given.
  listActiveAdmins(workspaceId, { session } = {}) { return this.collection.find({ workspaceId, role: "WORKSPACE_ADMIN", status: "active" }, { session, limit: 1000, projection: { _id: 1, userId: 1 } }).toArray(); }
  listActiveAdminRowsForUser(userId, { session } = {}) { return this.collection.find({ userId, role: "WORKSPACE_ADMIN", status: "active" }, { session, limit: 5000, projection: { _id: 1, workspaceId: 1 } }).toArray(); }

  async updateRole(id, role, now, { session } = {}) {
    if (!ROLES.includes(role)) throw new TypeError("Unknown membership role.");
    await this.collection.updateOne({ _id: id }, { $set: { role, updatedAt: now } }, { session });
  }

  async remove(id, { session } = {}) { const { deletedCount } = await this.collection.deleteOne({ _id: id }, { session }); return deletedCount === 1; }

  async deleteByWorkspace(workspaceId, { session } = {}) {
    const { deletedCount } = await this.collection.deleteMany({ workspaceId: scopedId(workspaceId, "workspaceId") }, { session });
    return deletedCount;
  }
}

module.exports = { MembershipRepository, ROLES, STATUSES };
