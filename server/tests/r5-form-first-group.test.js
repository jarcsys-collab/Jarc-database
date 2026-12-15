// R5-FORM regression (Render rehearsal 2026-12-07): a native form whose designer setting "Add new records to" is "The board's
// first group" is stored with groupId null (site/assets/FormsPanel.js → domain/form.js cleanForm). Its submissions must be
// placed in the board's FIRST ACTIVE (non-archived) group, never saved as "No group". Everything else about forms stays as
// it was: an explicit group, update forms, repeated submissions and permissions.
//
// Why the first NON-archived group: archived groups are hidden from the table ("Archived groups · Hidden from the table",
// site/assets/BoardGroups.js), the board's own "first group" for new rows is BoardModel.activeGroups[0] (the groups that
// aren't archived, site/assets/BoardModel.js activeGroups / quickAdd), and the defect is about the record being visible in
// the first group on the open board. A record put into an archived group would be hidden again.
//
// Harness: the real app (createApp, routes, services, validation) through tests/helpers startEntraApp on the in-memory
// FakeMongoClient (tests/support/fake-mongo.js, URI mongodb://fake.invalid), Entra sign-in with local test keys
// (tests/support/entra-tokens.js). No .env is read, no real MongoDB or network is used. Synthetic data only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { startEntraApp, SessionClient } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { openStream } = require("./support/sse-client");

const LIVE = { pollMs: 50, overlapMs: 2000, timings: { session: 150, access: 150, heartbeat: 1000 } };
const COLUMNS = [{ key: "serial", label: "Item", type: "text" }, { key: "note", label: "Note", type: "text" }];
const uuid = () => crypto.randomUUID();
const cookieOf = (client) => [...client.cookies].map(([k, v]) => `${k}=${v}`).join("; ");

describe("R5-FORM: a first-group form places its records in the board's first active group", () => {
  let app, issuer, admin, mia, vic, out, anon, ws;
  const client = () => new SessionClient(app.url, app.entra.appOrigin);
  const call = (c, method, p, body) => c.request(method, `/api/v1${p}`, body);
  const makeBoard = async (name, groups) => {
    const r = await call(admin, "POST", `/workspaces/${ws.id}/boards`, { name, columns: COLUMNS, ...(groups ? { groups } : {}) });
    assert.equal(r.status, 201, JSON.stringify(r.body)); return r.body.board;
  };
  const makeForm = async (board, over = {}) => {
    const r = await call(admin, "POST", `/boards/${board.id}/forms`, { name: `ZZ Form ${uuid().slice(0, 8)}`, status: "published", fields: [{ key: "serial" }, { key: "note" }], confirmation: "Thanks", ...over });
    assert.equal(r.status, 201, JSON.stringify(r.body)); return r.body.form;
  };
  const submit = (form, values, who = mia, extra = {}) => call(who, "POST", `/forms/${form.id}/submit`, { submissionKey: uuid(), values, ...extra });
  // Archives (or restores) groups by ID through the ordinary board update, as the board's group menu does.
  const setArchived = async (board, ids, archived = true) => {
    const current = (await call(admin, "GET", `/boards/${board.id}`)).body.board;
    const groups = current.groups.map((g) => ({ id: g.id, name: g.name, archived: ids.includes(g.id) ? archived : g.archived }));
    const r = await call(admin, "PATCH", `/boards/${board.id}`, { expectedVersion: current.version, groups });
    assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body.board;
  };
  const stored = async (id) => (await call(admin, "GET", `/records/${id}`)).body.record;
  const recordsNamed = async (board, serial) => (await call(admin, "GET", `/boards/${board.id}/records?limit=200`)).body.items.filter((r) => r.values.serial === serial);

  before(async () => {
    issuer = await createTokenIssuer();
    app = await startEntraApp({ issuer, live: LIVE }); // role_based (the default policy)
    admin = client(); mia = client(); vic = client(); out = client(); anon = client();
    await admin.signIn(issuer.person("ZZ Admin", { admin: true })); await mia.signIn(issuer.person("ZZ Mia")); await vic.signIn(issuer.person("ZZ Vic")); await out.signIn(issuer.person("ZZ Out"));
    ws = (await call(admin, "POST", "/workspaces", { name: "ZZ Forms R5" })).body.workspace;
    for (const [c, role] of [[mia, "MEMBER"], [vic, "VIEWER"]]) {
      const userId = (await call(c, "GET", "/me")).body.user.id;
      assert.equal((await call(admin, "POST", `/workspaces/${ws.id}/members`, { userId, role })).status, 201);
    }
  });
  after(async () => { await app?.close(); });

  test("the designer's \"first group\" choice is stored as groupId null (the setting this defect is about)", async () => {
    const board = await makeBoard("ZZ Board stored", [{ name: "ZZ Alpha" }, { name: "ZZ Beta" }]);
    const form = await makeForm(board, { groupId: null });
    assert.equal(form.groupId, null);
    assert.equal((await makeForm(board)).groupId, null, "no groupId sent → null, the same setting");
  });

  test("FIRST GROUP: groupId null on a board with groups [A, B] → the record is in A (not No group)", async () => {
    const board = await makeBoard("ZZ Board first", [{ name: "ZZ Alpha" }, { name: "ZZ Beta" }]);
    const [a] = board.groups;
    const form = await makeForm(board, { groupId: null });
    const r = await submit(form, { serial: "ZZ first-group 1" });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.record.groupId, a.id, `R5-FORM: the submission must land in the first group "${a.name}" (${a.id}); got ${JSON.stringify(r.body.record.groupId)} (null = "No group")`);
    assert.equal((await stored(r.body.record.id)).groupId, a.id, "stored in the first group, not only answered so");
  });

  test("FIRST GROUP ARCHIVED: the record goes to the first NON-archived group", async () => {
    const board = await makeBoard("ZZ Board archived first", [{ name: "ZZ Alpha" }, { name: "ZZ Beta" }, { name: "ZZ Gamma" }]);
    const [a, b] = board.groups;
    const form = await makeForm(board, { groupId: null });
    await setArchived(board, [a.id]);
    const r = await submit(form, { serial: "ZZ first-active 1" });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.record.groupId, b.id, `R5-FORM: with "${a.name}" archived the first active group is "${b.name}" (${b.id}); got ${JSON.stringify(r.body.record.groupId)}`);
  });

  test("EVERY GROUP ARCHIVED: no active group → saved without a group (null), as today", async () => {
    const board = await makeBoard("ZZ Board all archived", [{ name: "ZZ Alpha" }, { name: "ZZ Beta" }]);
    const form = await makeForm(board, { groupId: null });
    await setArchived(board, board.groups.map((g) => g.id));
    const r = await submit(form, { serial: "ZZ all-archived 1" });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.record.groupId, null);
  });

  test("NO GROUPS: a board without groups → saved without a group (null), as today", async () => {
    const board = await makeBoard("ZZ Board no groups", []);
    assert.equal(board.groups.length, 0);
    const form = await makeForm(board, { groupId: null });
    const r = await submit(form, { serial: "ZZ no-groups 1" });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.record.groupId, null);
  });

  test("EXPLICIT GROUP: a form set to group B puts its records in B (unchanged)", async () => {
    const board = await makeBoard("ZZ Board explicit", [{ name: "ZZ Alpha" }, { name: "ZZ Beta" }]);
    const [, b] = board.groups;
    const form = await makeForm(board, { groupId: b.id });
    assert.equal(form.groupId, b.id);
    const r = await submit(form, { serial: "ZZ explicit 1" });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.record.groupId, b.id);
  });

  test("EXPLICIT GROUP LATER ARCHIVED: the form keeps using that group (unchanged; the board still has it, archived)", async () => {
    // Baseline: the form's groupId is checked only when the form is saved (domain/form.js cleanForm); a submission passes it
    // to the record service, whose check (validation/resources.js groupIdFor) only requires the group to exist on the board.
    const board = await makeBoard("ZZ Board explicit archived", [{ name: "ZZ Alpha" }, { name: "ZZ Beta" }]);
    const [, b] = board.groups;
    const form = await makeForm(board, { groupId: b.id });
    await setArchived(board, [b.id]);
    const r = await submit(form, { serial: "ZZ explicit-archived 1" });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.record.groupId, b.id, "an explicitly chosen group is kept even when archived (as before R5-FORM)");
  });

  test("UPDATE FORM: never moves the record's group (first-group setting or an explicit group)", async () => {
    const board = await makeBoard("ZZ Board update", [{ name: "ZZ Alpha" }, { name: "ZZ Beta" }]);
    const [a, b] = board.groups;
    const created = (await call(admin, "POST", `/boards/${board.id}/records`, { values: { serial: "ZZ to update", note: "old" }, groupId: b.id })).body.record;
    assert.equal(created.groupId, b.id);
    const firstGroup = await makeForm(board, { name: "ZZ Update first", mode: "update", groupId: null, fields: [{ key: "note" }] });
    const r1 = await submit(firstGroup, { note: "new 1" }, mia, { recordId: created.id, expectedVersion: created.version });
    assert.equal(r1.status, 201, JSON.stringify(r1.body));
    assert.equal(r1.body.record.values.note, "new 1");
    assert.equal(r1.body.record.groupId, b.id, "an update form leaves the record in its group (not moved to the first group)");
    const explicit = await makeForm(board, { name: "ZZ Update explicit", mode: "update", groupId: a.id, fields: [{ key: "note" }] });
    const r2 = await submit(explicit, { note: "new 2" }, mia, { recordId: created.id, expectedVersion: r1.body.record.version });
    assert.equal(r2.status, 201, JSON.stringify(r2.body));
    assert.equal((await stored(created.id)).groupId, b.id, "still in its own group");
  });

  test("REPEATED SUBMISSION: the same submissionKey returns the same record, in the first group; no second record", async () => {
    const board = await makeBoard("ZZ Board repeat", [{ name: "ZZ Alpha" }, { name: "ZZ Beta" }]);
    const [a] = board.groups;
    const form = await makeForm(board, { groupId: null });
    const body = { submissionKey: uuid(), values: { serial: "ZZ repeat 1" } };
    const first = await call(mia, "POST", `/forms/${form.id}/submit`, body);
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const again = await call(mia, "POST", `/forms/${form.id}/submit`, body);
    assert.equal(again.status, 200); assert.equal(again.body.repeated, true);
    assert.equal(again.body.record.id, first.body.record.id, "the same record");
    const found = await recordsNamed(board, "ZZ repeat 1");
    assert.equal(found.length, 1, "one record only");
    assert.equal(found[0].groupId, a.id, `R5-FORM: the record is in the first group "${a.name}"; got ${JSON.stringify(found[0].groupId)}`);
  });

  test("PERMISSIONS unchanged: no session 401, viewer 403, outsider 404, and none of them creates a record", async () => {
    const board = await makeBoard("ZZ Board perms", [{ name: "ZZ Alpha" }, { name: "ZZ Beta" }]);
    const form = await makeForm(board, { groupId: null });
    const values = { serial: "ZZ refused 1" };
    assert.equal((await submit(form, values, anon)).status, 401);
    assert.equal((await submit(form, values, vic)).status, 403);
    assert.equal((await submit(form, values, out)).status, 404);
    assert.equal((await recordsNamed(board, "ZZ refused 1")).length, 0);
    // Designing stays a workspace admin's right.
    assert.equal((await call(mia, "POST", `/boards/${board.id}/forms`, { name: "ZZ Nope", status: "published", fields: [{ key: "serial" }] })).status, 403);
  });

  test("SUPERFORM (guided form): same submission path, same first-group placement", async () => {
    // Guided forms ("SuperForms", schemaVersion 2) are native forms with extra settings: they are submitted through the same
    // route and FormService.submit (routes/forms.js POST /forms/:formId/submit), so they get the same placement.
    const board = await makeBoard("ZZ Board guided", [{ name: "ZZ Alpha" }, { name: "ZZ Beta" }]);
    const [a] = board.groups;
    const form = await makeForm(board, { name: "ZZ Guided", groupId: null, layout: "wizard", review: true, sections: [{ id: "one", title: "One" }, { id: "two", title: "Two" }], fields: [{ key: "serial", section: "one" }, { key: "note", section: "two" }] });
    assert.equal(form.schemaVersion, 2); assert.equal(form.layout, "wizard"); assert.equal(form.groupId, null);
    const r = await submit(form, { serial: "ZZ guided 1", note: "x" });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.record.groupId, a.id, `R5-FORM: a guided form's record lands in the first group "${a.name}"; got ${JSON.stringify(r.body.record.groupId)}`);
  });

  test("LIVE: a form submission is announced to an open board (record.created for the new record, IDs only)", async () => {
    // Documents that the live stream already carries form submissions (record-service create writes record.created), so the
    // open board is told about the record; where it is drawn depends on its groupId (the browser test checks that).
    const board = await makeBoard("ZZ Board live", [{ name: "ZZ Alpha" }, { name: "ZZ Beta" }]);
    const form = await makeForm(board, { groupId: null });
    const s = await openStream(`${app.url}/api/v1/events`, { headers: { Cookie: cookieOf(admin) } });
    try {
      assert.equal(s.res.status, 200);
      assert.ok(await s.waitFor((m) => m.event === "ready"), "stream ready");
      const r = await submit(form, { serial: "ZZ live 1" });
      assert.equal(r.status, 201, JSON.stringify(r.body));
      const created = await s.waitFor((m) => m.event === "change" && m.data.action === "record.created" && m.data.recordId === r.body.record.id, 5000);
      assert.ok(created, "record.created is announced for the form's record");
      assert.equal(created.data.boardId, board.id);
      assert.doesNotMatch(JSON.stringify(created.data), /ZZ live 1/, "no values in the event");
    } finally { await s.close(); }
  });
});
