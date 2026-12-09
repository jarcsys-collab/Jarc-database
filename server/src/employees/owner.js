// The JARC owner as Employee Management decides it for owner-only views (P4-1 S0 inventory names, EM plan 24-P4-A4 §2): the
// same identity P3 protects as the Super Admin (access-admin.js superAdmin) and auth/access.js metadataAdmin() reads:
//   - an ACTIVE Super Admin account (ACCOUNT_MANAGEMENT staged / enforced), or
//   - the configured JARC_SUPER_ADMIN_TENANT_ID + JARC_SUPER_ADMIN_OBJECT_ID identity, signed in with Entra.
// NOT the JARC administrator role (JARC.Admin) and not EMPLOYEE_ADMIN_OIDS: those see counts only. API keys never.
const { isActiveSuperAdmin } = require("../auth/accounts");

const lower = (v) => (typeof v === "string" ? v.toLowerCase() : null);

function isOwner(actor, access) {
  if (!actor || actor.kind !== "entra" || !access) return false;
  if (access.accountMode && access.accountMode !== "off" && isActiveSuperAdmin(actor.account)) return true;
  const owner = access.superAdminIdentity;
  return Boolean(owner && lower(actor.tenantId) === owner.tenantId && lower(actor.entraObjectId) === owner.objectId);
}
// The configured owner's object ID (lower case) when it belongs to this tenant, else null.
function ownerObjectId(access, tenantId) {
  const owner = access?.superAdminIdentity;
  return owner && lower(tenantId) === owner.tenantId ? owner.objectId : null;
}

module.exports = { isOwner, ownerObjectId };
