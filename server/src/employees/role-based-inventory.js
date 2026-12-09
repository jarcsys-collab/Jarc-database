// Employee Management P4-1, S0 inventory (EM plan 24-P4-A4 §2, EM plan 49 §6 stage S0a): "what if ACCESS_POLICY were role_based".
// READ-ONLY and pure: it re-reads the JARC access index (jarc-access.js) that P2 already builds, with shared access removed in
// memory. No second model, no extra database read, no write, no setting. It never changes a decision anywhere: the live checks
// stay in auth/access.js.
//
// This slice covers A4 §2 sections:
//   A  person × workspace: today's effective role, the role after the switch, and a change code;
//   C  workspace safety: people with access today / after, active Workspace admin memberships after (must be ≥ 1);
//   D  global rights: who loses creating / deleting workspaces, and what is known about the JARC administrator role.
// Not yet: B (usage evidence), E (API-token impact), F (diff against an owner plan: needs the owner's seed plan, D-B1).
//
// "After the switch" = auth/access.js with shared access off (ACCESS_POLICY=role_based, JARC_BETA_OPEN_EDITING off):
//   SYSTEM_ADMIN when the person's JARC administrator role is known to be "yes" (jarc-access.js evaluate), otherwise the real
//   ACTIVE membership role (account-capped when ACCOUNT_MANAGEMENT=enforced), otherwise no access. Members-only workspaces
//   (JARC_MEMBERS_ONLY_WORKSPACE_IDS) already ignore shared access, so nothing changes there. Creating and deleting workspaces
//   become JARC-administrator only (access.js canManageWorkspaces / deletableWorkspace). Managing members and moderating comments
//   already need a real membership (or SYSTEM_ADMIN) and do not change.
// A JARC administrator role that is "unknown" (no live session) is projected as NOT an administrator, and the person is flagged
// adminRoleUnknown, so a loss shown for them may not happen if they hold JARC.Admin.
//
// Privacy: the same audience and the same workspace-metadata filter as P2 (EMPLOYEE_ADMIN_OIDS with jarcAccess; a listed
// workspace this viewer can't see is left out of every row, count and total). No object ID, JARC user ID or database _id is
// output. A4 §2 "names only in the owner's view": person rows (directory profile ID, display name, cells) only when
// `names` is true, which the router sets for the owner alone (owner.js); every other administrator gets counts only.
// Cells: only CHANGED cells are listed per person (SAME cells are counted in totals.cellCodes.SAME, never listed), so a
// row is at most one cell per visible workspace that changes.
const { RANK } = require("../auth/access");

const PEOPLE_MAX = 1000;
const CODES = Object.freeze(["SAME", "ADMIN_TO_MEMBER", "ADMIN_TO_VIEWER", "ADMIN_TO_NONE", "MEMBER_TO_NONE", "VIEWER_TO_NONE", "LOWER", "HIGHER"]);
// Person-level summary codes, most severe first (sort order of section A).
const PERSON_CODES = Object.freeze(["LOST_ALL", "LOSES_SOME", "SAME"]);
const ROLES = Object.freeze(["SYSTEM_ADMIN", "WORKSPACE_ADMIN", "MEMBER", "VIEWER"]);

const rank = (role) => (role ? RANK[role] || 0 : 0);
// One workspace cell's change code (today → after).
function changeCode(today, after) {
  if ((today || null) === (after || null)) return "SAME";
  if (!after) return today === "WORKSPACE_ADMIN" || today === "SYSTEM_ADMIN" ? "ADMIN_TO_NONE" : today === "MEMBER" ? "MEMBER_TO_NONE" : "VIEWER_TO_NONE";
  if (today === "WORKSPACE_ADMIN" && after === "MEMBER") return "ADMIN_TO_MEMBER";
  if (today === "WORKSPACE_ADMIN" && after === "VIEWER") return "ADMIN_TO_VIEWER";
  return rank(after) < rank(today) ? "LOWER" : "HIGHER";
}
const collator = new Intl.Collator("en", { sensitivity: "base", numeric: true });
const byText = (a, b) => collator.compare(a || "", b || "") || ((a || "") < (b || "") ? -1 : (a || "") > (b || "") ? 1 : 0);

// index: the JarcAccessIndex (visibleEntry, access). snap: the directory snapshot (records, non-enumerable oidById). state: the
// index's current state. hidden: listed workspaces this viewer can't see (Set of keys), or null.
// names: true for the owner only (person rows); false = counts only. ownerOid: the configured owner's object ID (lower case)
// or null, for D "owner keeps admin everywhere".
function roleBasedInventory(index, snap, state, hidden = null, { names = false, ownerOid = null } = {}) {
  const hide = hidden?.size ? hidden : null;
  // Workspaces in a stable order (name), the ones this viewer may see only; the key never leaves this function.
  const workspaces = [...state.workspaceById.values()].filter((w) => !hide || !hide.has(w.key)).sort((a, b) => byText(a.name, b.name));
  const position = new Map(workspaces.map((w, i) => [w.key, i]));
  const membersOnly = (key) => Boolean(index.access.membersOnlyWorkspace?.(key));
  const safety = workspaces.map((w) => ({ name: w.name, archived: w.archived, ...(membersOnly(w.key) ? { membersOnly: true } : {}), accessToday: 0, accessAfter: 0, losingAccess: 0, adminsToday: 0, adminMembershipsToday: 0, adminMembershipsAfter: 0, systemAdminsAfter: 0 }));

  // Directory record for each matched object ID (profile ID + display name), built once.
  const recordOf = new Map();
  for (const r of snap.records) { const oid = snap.oidById.get(r.id); if (oid) recordOf.set(String(oid).toLowerCase(), r); }

  const people = [];
  const totals = { people: 0, usable: 0, lostAll: 0, losesSome: 0, same: 0, cellsChanged: 0, adminRoleUnknownWithLoss: 0, withoutDirectoryRecord: 0 };
  const cellCodes = Object.fromEntries(CODES.map((c) => [c, 0]));
  const global = { loseCreateWorkspaces: 0, loseDeleteWorkspaces: 0, jarcAdmin: { yes: 0, no: 0, unknown: 0 }, owner: null };

  for (const [oid, raw] of state.byOid) {
    const e = index.visibleEntry(raw, hide);
    totals.people += 1;
    if (!e.usable) continue; // no access today and none after: nothing changes
    totals.usable += 1;
    global.jarcAdmin[e.jarcAdmin] += 1;
    const sysAfter = e.sys; // jarcAdmin "yes" only; the role itself does not depend on the policy
    const cells = [];
    let today = 0, after = 0, changed = 0;
    for (const w of e.workspaces) {
      const at = position.get(w.key);
      if (at === undefined) continue;
      const roleToday = w.effectiveRole || null;
      const roleAfter = sysAfter ? "SYSTEM_ADMIN" : w.explicit || null;
      if (!roleToday && !roleAfter) continue;
      const code = changeCode(roleToday, roleAfter);
      cellCodes[code] += 1;
      if (roleToday) { today += 1; safety[at].accessToday += 1; }
      if (roleToday === "WORKSPACE_ADMIN" || roleToday === "SYSTEM_ADMIN") safety[at].adminsToday += 1;
      // Memberships don't change at the switch: the active Workspace admin rows today are the ones after (usable people).
      if (w.memberActive && w.explicit === "WORKSPACE_ADMIN") safety[at].adminMembershipsToday += 1;
      if (roleAfter) { after += 1; safety[at].accessAfter += 1; }
      if (roleToday && !roleAfter) safety[at].losingAccess += 1;
      if (roleAfter === "SYSTEM_ADMIN") safety[at].systemAdminsAfter += 1;
      else if (roleAfter === "WORKSPACE_ADMIN" && w.memberActive) safety[at].adminMembershipsAfter += 1;
      if (code === "SAME") continue;
      changed += 1;
      cells.push({ workspace: at, today: roleToday, after: roleAfter, code, ...(w.membership ? { membership: { role: w.membership.role, status: w.membership.status } } : {}) });
    }
    const personCode = today > 0 && after === 0 ? "LOST_ALL" : cells.some((c) => rank(c.after) < rank(c.today)) ? "LOSES_SOME" : "SAME";
    // D: does the configured owner keep administration in every workspace this viewer can see?
    if (ownerOid && oid === ownerOid) {
      const adminIn = new Set(e.workspaces.filter((w) => position.has(w.key) && (sysAfter || w.explicit === "WORKSPACE_ADMIN")).map((w) => w.key));
      global.owner = { found: true, jarcAdmin: e.jarcAdmin, keepsAdminEverywhere: workspaces.every((w) => adminIn.has(w.key)), workspacesWithoutAdmin: workspaces.filter((w) => !adminIn.has(w.key)).length };
    }
    totals.cellsChanged += changed;
    if (personCode === "LOST_ALL") totals.lostAll += 1; else if (personCode === "LOSES_SOME") totals.losesSome += 1; else totals.same += 1;
    // Creating / deleting workspaces: shared access grants them today; after the switch only a JARC administrator.
    const loseCreate = e.shared && !sysAfter;
    if (loseCreate) { global.loseCreateWorkspaces += 1; global.loseDeleteWorkspaces += 1; }
    const unknownAdmin = e.jarcAdmin === "unknown";
    if (unknownAdmin && (personCode !== "SAME" || loseCreate)) totals.adminRoleUnknownWithLoss += 1;
    const r = recordOf.get(oid) || null;
    if (!r) totals.withoutDirectoryRecord += 1;
    people.push({
      id: r ? r.id : null, name: r ? r.values.displayName || null : null, status: e.status, jarcAdmin: e.jarcAdmin,
      ...(unknownAdmin ? { adminRoleUnknown: true } : {}), code: personCode, workspacesToday: today, workspacesAfter: after,
      losesWorkspaceCreateDelete: loseCreate, cells
    });
  }

  const severity = (code) => PERSON_CODES.indexOf(code);
  people.sort((a, b) => severity(a.code) - severity(b.code) || byText(a.name, b.name) || byText(a.id, b.id));
  const shown = people.slice(0, PEOPLE_MAX);
  const policy = state.policy;
  if (!global.owner) global.owner = ownerOid ? { found: false } : null;
  const notes = [];
  if (!policy.shared) notes.push("Shared access is already off on this server, so switching to role_based changes nothing shown here.");
  if (totals.adminRoleUnknownWithLoss) notes.push("Some people's JARC administrator role is unknown (no live JARC session). They are shown as not administrators; if they hold JARC.Admin, they keep access.");
  notes.push("Projection only: nothing is changed. Memberships stay as they are; the S1 seed plan (an owner decision) decides which rows to add before any switch.");
  notes.push("Not included yet: usage evidence, API key impact and the comparison with a seed plan.");
  if (!names) notes.push("Counts only: the list of people is shown to the JARC owner only.");
  if (state.truncated) notes.push("JARC holds more records than this view reads at once, so this inventory may be incomplete.");
  return {
    generatedAt: state.generatedAt, truncated: state.truncated, policy: { ...policy }, projectedPolicy: { accessPolicy: "role_based", betaOpenEditing: false },
    sections: ["A", "C", "D"],
    totals: { ...totals, cellCodes, ambiguousMatches: state.ambiguous },
    workspaces: safety.map((s) => ({ ...s, noAdminAfter: s.adminMembershipsAfter === 0 })),
    global,
    people: names ? { total: people.length, shown: shown.length, truncated: people.length > shown.length, items: shown } : { total: people.length, countsOnly: true },
    notes
  };
}

module.exports = { roleBasedInventory, changeCode, CODES, PERSON_CODES, ROLES, PEOPLE_MAX };
