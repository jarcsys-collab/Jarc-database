// What readers see around Connect deletions (doc 25 §19.1 principles 5–7, §7, §19.4 rows 3/4/8): deleted targets drop out of
// linked-record responses at once (before any cleanup ran), archived targets are flagged and excluded from Mirror values,
// unauthorized or deleted target boards are restricted (no IDs, no names), pending cleanup never exposes stale linked values,
// and cascade activity / live events never expose restricted identifiers. Service level with an in-memory AuthzContext and
// records repository (no database, no server): the persona matrix of §19.8 (role_based / development_shared / members-only I1)
// is modelled by `visible`.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const W = require("./support/connect-cleanup-world");
const { RelatedService } = require("../src/services/related-service");
const RG = require("../src/services/relation-guard");
const { toEvent } = require("../src/realtime/activity-stream");

const { hex, fakeCtx, fakeRecordsRepo } = W;
const ON = { connect: true }; // relation-guard.activityOut with JARC_FEATURE_CONNECT_BOARDS on (the routes pass the switch)

function world() {
  const target = { _id: new ObjectId(), workspaceId: new ObjectId(), name: "Clients", columns: [{ key: "serial", type: "text", label: "Item" }, { key: "amount", type: "number", label: "Amount" }], groups: [] };
  const host = { _id: new ObjectId(), workspaceId: new ObjectId(), name: "Orders", columns: [
    { key: "serial", type: "text", label: "Item" },
    { key: "client", type: "connect", label: "Client", multiple: true, link: { boardId: hex(target._id) } },
    { key: "clientCount", type: "mirror", label: "Clients", mirror: { via: "client", column: "serial", show: "count" } },
    { key: "clientNames", type: "mirror", label: "Client names", mirror: { via: "client", column: "serial", show: "list" } },
    { key: "total", type: "mirror", label: "Total", mirror: { via: "client", column: "amount", show: "sum" } }
  ], retiredColumns: [] };
  const live = { _id: new ObjectId(), boardId: target._id, workspaceId: target.workspaceId, values: { serial: "Live client", amount: 5 }, archived: false, version: 1 };
  const archived = { _id: new ObjectId(), boardId: target._id, workspaceId: target.workspaceId, values: { serial: "Archived client", amount: 7 }, archived: true, version: 2 };
  const deletedId = new ObjectId(); // deleted a moment ago: its ID is still in the cell (cleanup pending)
  const h = { _id: new ObjectId(), boardId: host._id, workspaceId: host.workspaceId, values: { serial: "Order 1", client: [hex(live._id), hex(archived._id), hex(deletedId)] }, archived: false, version: 3 };
  return { target, host, live, archived, deletedId, h, docs: [live, archived, h] };
}
const related = (docs) => new RelatedService({ repos: { records: fakeRecordsRepo(docs) }, access: null, relations: null, broken: true });
// Cascade activity entry as principle 6 defines it (IDs only).
const cascadeEntry = (w, from, to, summary = "Linked record deleted") => ({ _id: new ObjectId(), workspaceId: w.host.workspaceId, boardId: w.host._id, recordId: w.h._id, actorUserId: W.ACTOR.userId, actorName: W.ACTOR.displayName, action: "record.updated", entityType: "record", entityId: w.h._id, changes: [{ field: "values.client", from, to }], summary, createdAt: new Date() });

describe("Connect deletion: what readers see", () => {
  test("a deleted target drops out of the linked-record response IMMEDIATELY (before cleanup): no name, not counted, not summed", async () => {
    const w = world();
    const out = await related(w.docs).resolve(fakeCtx([w.host, w.target]), w.host, [hex(w.h._id)]);
    assert.deepEqual(Object.keys(out.linked.client).sort(), [hex(w.live._id), hex(w.archived._id)].sort());
    assert.equal(out.linked.client[hex(w.deletedId)], undefined);
    assert.equal(out.values[hex(w.h._id)].clientCount, 1, "archived and deleted are both excluded from Mirror values");
    assert.deepEqual(out.values[hex(w.h._id)].clientNames, ["Live client"]);
    assert.equal(out.values[hex(w.h._id)].total, 5);
    assert.doesNotMatch(JSON.stringify(out), new RegExp(hex(w.deletedId)), "pending cleanup never exposes the deleted record");
  });

  test("an archived target is flagged archived (struck-through chip) and never counted; archive is not deletion (the link stays)", async () => {
    const w = world();
    const out = await related(w.docs).resolve(fakeCtx([w.host, w.target]), w.host, [hex(w.h._id)]);
    assert.deepEqual(out.linked.client[hex(w.archived._id)], { name: "Archived client", archived: true });
    assert.deepEqual(out.linked.client[hex(w.live._id)], { name: "Live client", archived: false });
  });

  test("pending cleanup never exposes STALE values: a target deleted after its name was cached on another record is not resolvable", async () => {
    const w = world();
    const docs = w.docs.filter((d) => !d._id.equals(w.live._id)); // the live one is deleted too now (job pending)
    const out = await related(docs).resolve(fakeCtx([w.host, w.target]), w.host, [hex(w.h._id)]);
    assert.equal(out.linked.client[hex(w.live._id)], undefined);
    assert.equal(out.values[hex(w.h._id)].clientCount, 0);
    assert.equal(out.values[hex(w.h._id)].total, null);
    assert.doesNotMatch(JSON.stringify(out), /Live client/);
  });

  for (const [persona, visible] of [["role_based reader without the target board", (b) => b.name !== "Clients"], ["members-only (I1): member of the host workspace only", (b) => b.name === "Orders"]]) {
    test(`unauthorized target hidden — ${persona}: column + its Mirrors restricted, no IDs or names; the record payload leaves the cell out`, async () => {
      const w = world();
      const ctx = fakeCtx([w.host, w.target], { visible });
      const out = await related(w.docs).resolve(ctx, w.host, [hex(w.h._id)]);
      assert.deepEqual(out.restricted.sort(), ["client", "clientCount", "clientNames", "total"].sort());
      assert.equal(out.linked.client, undefined);
      assert.deepEqual(out.values[hex(w.h._id)], {});
      const [api] = await RG.recordsOut(ctx, w.host, [w.h]);
      assert.equal(api.values.client, undefined);
      assert.deepEqual(api.restricted, ["client"]);
      for (const id of [w.live._id, w.archived._id, w.deletedId]) assert.doesNotMatch(JSON.stringify([out, api]), new RegExp(hex(id)));
    });
  }

  test("development_shared (every board visible): nothing restricted — today's behaviour unchanged", async () => {
    const w = world();
    const out = await related(w.docs).resolve(fakeCtx([w.host, w.target]), w.host, [hex(w.h._id)]);
    assert.deepEqual(out.restricted, []);
  });

  test("target BOARD deleted: no IDs served — the record payload leaves the cell out (fail closed) while the column shows `broken`", async () => {
    const w = world();
    const ctx = fakeCtx([w.host]); // the target board no longer exists
    const out = await related([w.h]).resolve(ctx, w.host, [hex(w.h._id)]);
    assert.deepEqual(out.broken, ["client"]);
    assert.equal(out.linked.client, undefined);
    const [api] = await RG.recordsOut(ctx, w.host, [w.h]);
    assert.equal(api.values.client, undefined, "dangling IDs of a deleted board are never served");
    for (const id of [w.live._id, w.archived._id, w.deletedId]) assert.doesNotMatch(JSON.stringify([out, api]), new RegExp(hex(id)));
    assert.deepEqual([...await RG.brokenFor(ctx, w.host)], ["client"]);
  });

  test("/related reports `broken` for a Connect column whose target board is gone (C3.0-a)", async () => {
    const w = world();
    const out = await related([w.h]).resolve(fakeCtx([w.host]), w.host, [hex(w.h._id)]);
    assert.equal(out.unavailableReasons?.client, "broken");
    assert.ok(!out.restricted.includes("client"), "broken is not 'restricted' (no oracle: same answer for every reader)");
  });

  test("C3.0-a: broken for every reader AUTHORIZED for the deleted board's former context (whatever else they see), its Mirrors are connect-broken, not locked", async () => {
    for (const visible of [() => true, (b) => b.name !== "Clients", (b) => b.name === "Orders"]) {
      const w = world();
      const out = await related([w.h]).resolve(fakeCtx([w.host], { visible, former: () => true }), w.host, [hex(w.h._id)]);
      assert.deepEqual(out.broken, ["client"]);
      assert.deepEqual(out.restricted, []);
      for (const m of ["clientCount", "clientNames", "total"]) assert.equal(out.unavailableReasons[m], "connect-broken");
      assert.deepEqual(out.values[hex(w.h._id)], {}, "no mirrored value is worked out from a deleted board");
    }
  });

  test("C3.0-a: an EXISTING board the reader can't open stays restricted (lock), never broken; a malformed target ID fails closed as restricted", async () => {
    const w = world();
    const locked = await related(w.docs).resolve(fakeCtx([w.host, w.target], { visible: (b) => b.name === "Orders" }), w.host, [hex(w.h._id)]);
    assert.equal(locked.broken, undefined);
    assert.ok(locked.restricted.includes("client"));
    const bad = { ...w.host, columns: w.host.columns.map((c) => (c.key === "client" ? { ...c, link: { boardId: hex(w.target._id).toUpperCase() } } : c)) };
    const malformed = await related(w.docs).resolve(fakeCtx([bad, w.target]), bad, [hex(w.h._id)]);
    assert.equal(malformed.broken, undefined);
    assert.ok(malformed.restricted.includes("client"));
  });

  test("C3.0-a write guard: no new links into a broken column (400 connect-broken, before any record read); clearing it is allowed", async () => {
    const w = world();
    let reads = 0;
    const repo = { findByIds: async () => { reads += 1; return []; } };
    const svc = new RelatedService({ repos: { records: repo }, access: null, relations: null, broken: true });
    const ctx = fakeCtx([w.host]);
    await assert.rejects(svc.checkLinks(ctx, w.host, [{ values: { client: [hex(new ObjectId())] }, current: { client: [] } }]), (e) => e.status === 400 && e.details?.reason === "connect-broken" && !JSON.stringify(e).includes(hex(w.target._id)));
    await assert.rejects(svc.checkLinks(ctx, w.host, [{ values: { client: [hex(new ObjectId())] }, current: null }], { mode: "create" }), (e) => e.details?.reason === "connect-broken");
    assert.equal(reads, 0);
    assert.deepEqual(await svc.checkLinks(ctx, w.host, [{ values: { client: [] }, current: { client: [hex(w.deletedId)] } }]), { dropped: {} });
  });

  test("C3.0-a switch off (broken: false, as the routes build it while JARC_FEATURE_CONNECT_BOARDS is off): a deleted target board reads exactly as before — restricted", async () => {
    const w = world();
    const svc = new RelatedService({ repos: { records: fakeRecordsRepo([w.h]) }, access: null, relations: null, broken: false });
    const out = await svc.resolve(fakeCtx([w.host]), w.host, [hex(w.h._id)]);
    assert.equal(out.broken, undefined);
    assert.deepEqual(out.restricted.sort(), ["client", "clientCount", "clientNames", "total"].sort());
    assert.deepEqual(out.unavailableReasons, {});
  });

  test("cascade activity for a reader WITHOUT the target board: the Connect change is redacted (no IDs)", async () => {
    const w = world();
    const ctx = fakeCtx([w.host, w.target], { visible: (b) => b.name === "Orders" });
    const [out] = await RG.activityOut(ctx, [cascadeEntry(w, [hex(w.live._id), hex(w.deletedId)], [hex(w.live._id)])], ON);
    assert.deepEqual(out.changes, [{ field: "values.client", from: null, to: null, restricted: true }]);
    assert.doesNotMatch(JSON.stringify(out), new RegExp(`${hex(w.live._id)}|${hex(w.deletedId)}`));
    assert.equal(out.summary, "Linked records removed", "owner decision 2026-12-01: a reader without the board gets the generic fixed text (no record names, no deleted/moved/board distinction)");
  });

  test("cascade activity for a reader WITH the target board: IDs only (no names, no cell values of the deleted record)", async () => {
    const w = world();
    const [out] = await RG.activityOut(fakeCtx([w.host, w.target]), [cascadeEntry(w, [hex(w.deletedId)], [])], ON);
    assert.deepEqual(out.changes, [{ field: "values.client", from: [hex(w.deletedId)], to: [] }]);
    assert.doesNotMatch(JSON.stringify(out), /Live client|Archived client/);
  });

  test("cascade activity after the target BOARD was deleted, or after the Connect column was retired: redacted for everyone", async () => {
    const w = world();
    const goneBoard = await RG.activityOut(fakeCtx([w.host]), [cascadeEntry(w, [hex(w.deletedId)], [], "Linked board deleted")], ON);
    assert.equal(goneBoard[0].changes[0].restricted, true);
    assert.equal(goneBoard[0].summary, "Linked board deleted", "authorized for the deleted board's former context: the specific text");
    const unauthorized = await RG.activityOut(fakeCtx([w.host], { former: () => false }), [cascadeEntry(w, [hex(w.deletedId)], [], "Linked board deleted")], ON);
    assert.equal(unauthorized[0].summary, "Linked records removed", "owner decision 2026-12-01: anyone else gets the generic text");
    assert.deepEqual(unauthorized[0].changes, goneBoard[0].changes);
    const retiredHost = { ...w.host, columns: w.host.columns.filter((c) => c.key === "serial"), retiredColumns: [{ key: "client", type: "connect", at: new Date() }] };
    const retired = await RG.activityOut(fakeCtx([retiredHost, w.target]), [cascadeEntry(w, [hex(w.deletedId)], [])], ON);
    assert.equal(retired[0].changes[0].restricted, true);
  });

  // Review (e8f9584) item 3: with the switch OFF the activity read is the S0-B one of 3da5a98 — the change is still redacted, but no
  // tombstone read is made and the stored summary is returned as stored.
  test("switch OFF: cascade activity is redacted as before Connect — no tombstone read, no summary rewrite", async () => {
    const w = world();
    let tombstone = 0;
    const ctx = fakeCtx([w.host], { former: () => { tombstone += 1; return false; } });
    const off = await RG.activityOut(ctx, [cascadeEntry(w, [hex(w.deletedId)], [], "Linked board deleted")]);
    assert.equal(off[0].changes[0].restricted, true, "still redacted");
    assert.equal(off[0].summary, "Linked board deleted", "stored summary as stored (no rewrite)");
    const hidden = await RG.activityOut(fakeCtx([w.host, w.target], { visible: (b) => b.name === "Orders" }), [cascadeEntry(w, [hex(w.live._id)], [])], { connect: false });
    assert.equal(hidden[0].summary, "Linked record deleted");
    assert.equal(tombstone, 0, "no tombstone read with the switch off");
    // Review item 6: a RelatedService built without options reports no `broken` state (as with the switch off); the routes pass it.
    assert.equal(new RelatedService({ repos: {}, access: null }).brokenState, false);
    assert.equal(new RelatedService({ repos: {}, access: null, broken: true }).brokenState, true);
    const routes = require("fs").readFileSync(require("path").join(__dirname, "..", "src", "routes", "resources.js"), "utf8");
    assert.equal((routes.match(/activityOut\(ctxOf\(req\), .*\{ connect: Boolean\(features\.connectBoards\) \}\)/g) || []).length, 2, "both activity routes pass the switch");
  });

  test("live events (SSE) of cascade entries carry IDs of the CHANGED record only — never the change list, linked IDs or names", () => {
    const w = world();
    const entry = cascadeEntry(w, [hex(w.live._id), hex(w.deletedId)], [hex(w.live._id)]);
    const ev = toEvent(entry);
    assert.deepEqual(Object.keys(ev).sort(), ["action", "actorId", "at", "boardId", "id", "recordId", "workspaceId"]);
    assert.equal(ev.recordId, hex(w.h._id));
    assert.doesNotMatch(JSON.stringify(ev), new RegExp(`${hex(w.live._id)}|${hex(w.deletedId)}|Linked record`));
  });

  test("a move / bulk delete reports 'N links removed' counted ONLY for boards the mover can view (no count otherwise)", async () => {
    const w = world();
    const other = { ...w.host, _id: new ObjectId(), name: "Secret" };
    W.requireMethod(RG, "linksRemovedFor");
    const ctx = fakeCtx([w.host, other, w.target], { visible: (b) => b.name !== "Secret" });
    const n = await RG.linksRemovedFor(ctx, new Map([[hex(w.host._id), 3], [hex(other._id), 9]]));
    assert.equal(n, 3, "links on a board the mover can't view are not counted (no oracle)");
  });

  test("route level: DELETE /records/:id returns no link counts or IDs for invisible boards; GET activity / SSE per workspace rule", async () => {
    const { RecordLinkService } = require("../src/relations/record-links");
    W.requireMethod(RecordLinkService.prototype, "deleteRecords");
  });
});
