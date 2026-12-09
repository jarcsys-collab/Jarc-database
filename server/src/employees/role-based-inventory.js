// Employee Management P4-1, S0 inventory (EM plan 24-P4-A4 §2, EM plan 49 §6 stage S0a): "what if ACCESS_POLICY were role_based".
// READ-ONLY and pure: it re-reads the JARC access index (jarc-access.js) that P2 already builds, with shared access removed in
// memory. No second model, no extra database read, no write, no setting. It never changes a decision anywhere: the live checks
// stay in auth/access.js.
//
// A4 §2 sections:
//   A  person × workspace: today's effective role, the role after the switch, and a change code;
//   B  usage evidence (usage-evidence.js): activity entries in the last 90 days and boards created, per person and workspace,
//      and whether the person signed in within 30 days, so "has access" can be told from "uses it";
//   C  workspace safety: people with access today / after, active Workspace admin memberships (must be ≥ 1 after), and
//      whether the workspace's creator is still registered and active;
//   D  global rights: who loses creating / deleting workspaces, the JARC administrator role, and the owner;
//   E  API-key impact: each ACTIVE board key's readable boards today vs after (token owners are evaluated WITHOUT the JARC
//      administrator role, as services/api-token-service.js roleOf does: membership, else shared access unless members-only).
// Not built: F (diff against the owner's seed plan; needs D-B1). B and E come from bounded reads that may be unavailable
// (evidence null or a part null): the section then says available: false and the rest still answers.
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
const TOKENS_MAX = 500;
const SIGNED_IN_DAYS = 30;
const DAY = 24 * 60 * 60 * 1000;
const TOKEN_CODES = Object.freeze(["TOKEN_STOPS", "TOKEN_NARROWED", "OWNER_NOT_MATCHED", "TOKEN_ALREADY_STOPPED", "TOKEN_OK"]);
const hexOf = (id) => (id === null || id === undefined ? null : typeof id.toHexString === "function" ? id.toHexString() : String(id));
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
// evidence: usage-evidence.js loadEvidence() result, or null (sections B and E unavailable).
function roleBasedInventory(index, snap, state, hidden = null, { names = false, ownerOid = null, evidence = null } = {}) {
  const hide = hidden?.size ? hidden : null;
  // Workspaces in a stable order (name), the ones this viewer may see only; the key never leaves this function.
  const workspaces = [...state.workspaceById.values()].filter((w) => !hide || !hide.has(w.key)).sort((a, b) => byText(a.name, b.name));
  const position = new Map(workspaces.map((w, i) => [w.key, i]));
  const membersOnly = (key) => Boolean(index.access.membersOnlyWorkspace?.(key));
  const safety = workspaces.map((w) => ({ name: w.name, archived: w.archived, ...(membersOnly(w.key) ? { membersOnly: true } : {}), accessToday: 0, accessAfter: 0, losingAccess: 0, losingUsedAccess: 0, adminsToday: 0, adminMembershipsToday: 0, adminMembershipsAfter: 0, systemAdminsAfter: 0 }));

  // Directory record for each matched object ID (profile ID + display name), built once.
  const recordOf = new Map();
  for (const r of snap.records) { const oid = snap.oidById.get(r.id); if (oid) recordOf.set(String(oid).toLowerCase(), r); }

  // Evidence lookups by JARC user (the user key never leaves this function).
  const userOf = new Map(); // object ID → JARC user key
  for (const [user, oid] of state.oidByUser || []) userOf.set(oid, user);
  const activity = evidence?.activity || null, created = evidence?.boards || null;
  const usageOf = (wKey, user) => ({ activity: activity && user ? activity.counts.get(`${wKey}|${user}`) || 0 : null, boardsCreated: created && user ? created.counts.get(`${wKey}|${user}`) || 0 : null });
  const signedInSince = evidence ? new Date(evidence.at.getTime() - SIGNED_IN_DAYS * DAY) : null;
  const usage = { available: Boolean(activity || created), activityAvailable: Boolean(activity), boardsAvailable: Boolean(created), days: evidence?.usageDays ?? null, signedInDays: SIGNED_IN_DAYS, truncated: Boolean(activity?.truncated || created?.truncated), cellsLosingUsedAccess: 0, peopleLosingUsedAccess: 0, peopleLosingUnusedAccessOnly: 0, signedInRecently: 0 };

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
    const user = userOf.get(oid) || null;
    let today = 0, after = 0, changed = 0, lostUsed = 0, lostAny = 0, activityTotal = 0, boardsTotal = 0;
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
      const u = usageOf(w.key, user);
      activityTotal += u.activity || 0; boardsTotal += u.boardsCreated || 0;
      const used = (u.activity || 0) > 0 || (u.boardsCreated || 0) > 0;
      if (roleToday && !roleAfter) {
        safety[at].losingAccess += 1; lostAny += 1;
        if (used) { lostUsed += 1; usage.cellsLosingUsedAccess += 1; safety[at].losingUsedAccess += 1; }
      }
      if (roleAfter === "SYSTEM_ADMIN") safety[at].systemAdminsAfter += 1;
      else if (roleAfter === "WORKSPACE_ADMIN" && w.memberActive) safety[at].adminMembershipsAfter += 1;
      if (code === "SAME") continue;
      changed += 1;
      cells.push({ workspace: at, today: roleToday, after: roleAfter, code, ...(w.membership ? { membership: { role: w.membership.role, status: w.membership.status } } : {}), ...(usage.available ? { usage: u } : {}) });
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
    const recent = signedInSince && e.lastSignInAt ? e.lastSignInAt >= signedInSince : signedInSince ? false : null;
    if (recent) usage.signedInRecently += 1;
    if (lostUsed) usage.peopleLosingUsedAccess += 1; else if (lostAny && usage.available) usage.peopleLosingUnusedAccessOnly += 1;
    people.push({
      id: r ? r.id : null, name: r ? r.values.displayName || null : null, status: e.status, jarcAdmin: e.jarcAdmin,
      ...(unknownAdmin ? { adminRoleUnknown: true } : {}), code: personCode, workspacesToday: today, workspacesAfter: after,
      losesWorkspaceCreateDelete: loseCreate, cells,
      ...(evidence ? { signedInWithin30Days: recent } : {}), ...(usage.available ? { usage: { activity: activity ? activityTotal : null, boardsCreated: created ? boardsTotal : null, losesUsedWorkspaces: lostUsed } } : {})
    });
  }

  // C: the workspace creator, from the evidence (null: unknown or not read).
  const creators = evidence?.creators || null;
  for (const [i, w] of workspaces.entries()) {
    if (!creators) { safety[i].creator = null; continue; }
    const user = creators.get(w.key) || null;
    const oid = user ? state.oidByUser?.get(user) : null;
    const entry = oid ? state.byOid.get(oid) : null;
    safety[i].creator = !user ? "unknown" : !entry ? "not_matched" : entry.usable ? "active" : "inactive";
  }

  // E: API-key impact. Board keys only; Fabric keys are counted (their access comes from allowlists, not workspace roles).
  const tokens = tokenImpact({ evidence, state, position, workspaces, recordOf, names });

  const severity = (code) => PERSON_CODES.indexOf(code);
  people.sort((a, b) => severity(a.code) - severity(b.code) || byText(a.name, b.name) || byText(a.id, b.id));
  const shown = people.slice(0, PEOPLE_MAX);
  const policy = state.policy;
  if (!global.owner) global.owner = ownerOid ? { found: false } : null;
  const notes = [];
  if (!policy.shared) notes.push("Shared access is already off on this server, so switching to role_based changes nothing shown here.");
  if (totals.adminRoleUnknownWithLoss) notes.push("Some people's JARC administrator role is unknown (no live JARC session). They are shown as not administrators; if they hold JARC.Admin, they keep access.");
  notes.push("Projection only: nothing is changed. Memberships stay as they are; the S1 seed plan (an owner decision) decides which rows to add before any switch.");
  notes.push("Not included: the comparison with a seed plan (it needs the owner's plan).");
  if (!usage.available) notes.push("Usage evidence couldn't be read, so it isn't shown.");
  if (!tokens.available) notes.push("API keys couldn't be read, so their impact isn't shown.");
  if (!names) notes.push("Counts only: the list of people is shown to the JARC owner only.");
  if (state.truncated) notes.push("JARC holds more records than this view reads at once, so this inventory may be incomplete.");
  return {
    generatedAt: state.generatedAt, truncated: state.truncated, policy: { ...policy }, projectedPolicy: { accessPolicy: "role_based", betaOpenEditing: false },
    sections: ["A", ...(usage.available ? ["B"] : []), "C", "D", ...(tokens.available ? ["E"] : [])],
    totals: { ...totals, cellCodes, ambiguousMatches: state.ambiguous },
    workspaces: safety.map((s) => ({ ...s, noAdminAfter: s.adminMembershipsAfter === 0 })),
    global,
    usage,
    tokens,
    people: names ? { total: people.length, shown: shown.length, truncated: people.length > shown.length, items: shown } : { total: people.length, countsOnly: true },
    notes
  };
}

// E: one row per active board key with at least one workspace this viewer can see. today / after: readable boards = boards in
// the key's list that are now in one of its workspaces where the owner has a role (api-token-service.js roleOf, never the JARC
// administrator role). A key touching a workspace the viewer can't see is judged on the visible part only.
function tokenImpact({ evidence, state, position, workspaces, recordOf, names }) {
  const list = evidence?.tokens || null;
  if (!list) return { available: false };
  const counts = Object.fromEntries(TOKEN_CODES.map((c) => [c, 0]));
  let fabric = 0;
  const items = [];
  for (const t of list.items) {
    if (t.product === "fabric") { fabric += 1; continue; }
    const tokenWs = (Array.isArray(t.workspaceIds) && t.workspaceIds.length ? t.workspaceIds : [t.workspaceId]).map(hexOf).filter((k) => k && position.has(k));
    if (!tokenWs.length) continue;
    const inScope = new Set(tokenWs);
    const oid = state.oidByUser?.get(hexOf(t.ownerUserId)) || null;
    const entry = oid ? state.byOid.get(oid) : null;
    const roles = new Map();
    if (entry && entry.usable) for (const w of entry.workspaces) if (inScope.has(w.key)) roles.set(w.key, { today: w.explicit || w.sharedRole || null, after: w.explicit || null });
    let boardsToday = 0, boardsAfter = 0, boardsListed = 0;
    for (const b of Array.isArray(t.boardIds) ? t.boardIds : []) {
      const k = state.boardWorkspace?.get(hexOf(b));
      if (!k || !inScope.has(k)) continue;
      boardsListed += 1;
      if (roles.get(k)?.today) boardsToday += 1;
      if (roles.get(k)?.after) boardsAfter += 1;
    }
    const code = !entry ? "OWNER_NOT_MATCHED" : boardsToday === 0 ? "TOKEN_ALREADY_STOPPED" : boardsAfter === 0 ? "TOKEN_STOPS" : boardsAfter < boardsToday ? "TOKEN_NARROWED" : "TOKEN_OK";
    counts[code] += 1;
    if (names) {
      const r = oid ? recordOf.get(oid) || null : null;
      items.push({
        name: typeof t.name === "string" ? t.name.slice(0, 100) : null, owner: { id: r ? r.id : null, name: r ? r.values.displayName || null : null },
        access: Array.isArray(t.scopes) && t.scopes.includes("records.write") ? "read_write" : "read",
        workspaces: tokenWs.map((k) => workspaces[position.get(k)].name), boardsListed, boardsToday, boardsAfter, code,
        lastUsedAt: t.lastUsedAt instanceof Date ? t.lastUsedAt.toISOString() : null, requestCount: Number.isFinite(t.requestCount) ? t.requestCount : 0
      });
    }
  }
  const order = (c) => TOKEN_CODES.indexOf(c);
  items.sort((a, b) => order(a.code) - order(b.code) || byText(a.owner.name, b.owner.name) || byText(a.name, b.name));
  const total = Object.values(counts).reduce((n, x) => n + x, 0);
  return { available: true, truncated: Boolean(list.truncated), total, codes: counts, fabricUnaffected: fabric, ...(names ? { shown: Math.min(items.length, TOKENS_MAX), items: items.slice(0, TOKENS_MAX) } : { countsOnly: true }) };
}

module.exports = { roleBasedInventory, tokenImpact, TOKEN_CODES, changeCode, CODES, PERSON_CODES, ROLES, PEOPLE_MAX };
