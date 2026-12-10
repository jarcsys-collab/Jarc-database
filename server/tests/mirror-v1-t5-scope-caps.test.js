// Gate T-5 (doc 43 §2.3 / §6): the owner's Mirror presentation and aggregate rules (doc 35 §9: R-F2 per-cell list cap with the
// `listTruncated` / "list-truncated" marker; R-A1 complete-or-nothing aggregates; R-A2 separate linkedRecords / nonEmptyValues)
// hold under EVERY JARC_MIRROR_COLUMNS scope that shows values (read = unset, on, workspaces: with both boards listed), and the
// scopes that show NO values (off, workspaces: with the host or the linked board unlisted) never send a cap, an incomplete mark, a
// count or a partial mark for the Mirror keys (no oracle about the linked data through the markers).
// Service level, in-memory fakes, Connect-on path (broken: true passed explicitly: Connect review 6, df80701, makes false the
// constructor default, so this file does not depend on the default). Synthetic data only. Written to run unchanged on e9362ac and
// on the merged Connect + Mirror build.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const { RelatedService, LIMITS } = require("../src/services/related-service");
const { parseMirrorColumns } = require("../src/config");
const W = require("./support/connect-cleanup-world");

const hex = (id) => id.toHexString();
const svc = (docs, value) => new RelatedService({ repos: { records: W.fakeRecordsRepo(docs) }, access: null, relations: null, broken: true, mirrorColumns: parseMirrorColumns(value) });

// One host record per entry of `links`, each linked to that many records on the target board.
function world(links, { noteChars = 300 } = {}) {
  const wsHost = new ObjectId(), wsTarget = new ObjectId();
  const target = { _id: new ObjectId(), workspaceId: wsTarget, name: "Clients", columns: [{ key: "serial", type: "text" }, { key: "note", type: "text" }, { key: "amount", type: "number" }], groups: [] };
  const host = { _id: new ObjectId(), workspaceId: wsHost, name: "Orders", groups: [], columns: [
    { key: "serial", type: "text" },
    { key: "client", type: "connect", multiple: true, link: { boardId: hex(target._id) } },
    { key: "notes", type: "mirror", mirror: { via: "client", column: "note", show: "list" } },
    { key: "total", type: "mirror", mirror: { via: "client", column: "amount", show: "sum" } },
    { key: "n", type: "mirror", mirror: { via: "client", column: "note", show: "count" } }] };
  const linked = [], hosts = [];
  links.forEach((count, i) => {
    const mine = Array.from({ length: count }, (_, j) => ({ _id: new ObjectId(), boardId: target._id, values: { serial: `C${i}-${j}`, note: `${j}`.padEnd(noteChars, "n"), amount: 1 }, archived: false }));
    linked.push(...mine);
    hosts.push({ _id: new ObjectId(), boardId: host._id, values: { serial: `H${i}`, client: mine.map((d) => hex(d._id)) } });
  });
  return { wsHost: hex(wsHost), wsTarget: hex(wsTarget), target, host, hosts, docs: [...linked, ...hosts], ids: hosts.map((h) => hex(h._id)) };
}
const MIRRORS = ["notes", "total", "n"];
const run = (w, value) => svc(w.docs, value).resolve(W.fakeCtx([w.host, w.target]), w.host, w.ids);

describe("T-5: R-F2 / R-A1 / R-A2 under every JARC_MIRROR_COLUMNS scope that shows values", () => {
  const showing = (w) => [undefined, "read", "on", `workspaces:${w.wsHost},${w.wsTarget}`];

  test("R-F2: a long list is capped per cell with listTruncated { shown, total, shortened }; sum and count use the complete resolution", async () => {
    const w = world([100]);
    const [id] = w.ids;
    for (const value of showing(w)) {
      const out = await run(w, value);
      const shown = out.values[id].notes;
      assert.ok(Array.isArray(shown) && shown.length < 100, `${value}: list capped`);
      assert.ok(Buffer.byteLength(JSON.stringify(shown)) <= LIMITS.listCellBytes, `${value}: within listCellBytes`);
      assert.deepEqual(out.listTruncated?.[id]?.notes, { shown: shown.length, total: 100, shortened: false }, `${value}: list-truncated marker`);
      assert.equal(out.values[id].total, 100, `${value}: sum over all 100`);
      assert.equal(out.values[id].n, 100, `${value}: count over all 100`);
      assert.deepEqual(out.counts?.[id]?.n, { linkedRecords: 100, nonEmptyValues: 100 }, `${value}: R-A2 counts`);
      assert.equal(out.incomplete, undefined, `${value}: a display cap is not incompleteness`);
      assert.deepEqual(out.unavailable, [], `${value}: nothing unavailable`);
    }
  });

  test("R-A1: a cell over the per-cell bound is incomplete for THAT record (no partial sum / count / list); other records complete", async () => {
    const w = world([LIMITS.perCell + 1, 2, 3], { noteChars: 5 });
    for (const value of showing(w)) {
      const out = await run(w, value);
      assert.deepEqual(out.incomplete?.[w.ids[0]], { client: "cell-limit", notes: "cell-limit", total: "cell-limit", n: "cell-limit" }, `${value}: incomplete whole`);
      assert.deepEqual(out.values[w.ids[0]], {}, `${value}: no partial aggregate presented`);
      assert.equal(out.values[w.ids[1]].total, 2, `${value}`);
      assert.equal(out.values[w.ids[2]].total, 3, `${value}`);
      assert.equal(out.partial.total, "cell-limit", `${value}: column-level mark kept`);
    }
  });

  test("the answers are identical across read, unset, on and workspaces: (both listed): the scope never changes a shown value or marker", async () => {
    const w = world([LIMITS.perCell + 1, 100, 1]);
    const [base, ...rest] = await Promise.all(showing(w).map((v) => run(w, v)));
    for (const out of rest) assert.deepEqual(out, base);
  });
});

describe("T-5: scopes that show NO Mirror values send no Mirror cap, incomplete, count or partial mark", () => {
  const hidden = (w) => [["off", "mirror-off"], [`workspaces:${w.wsHost}`, "mirror-out-of-scope"], [`workspaces:${w.wsTarget}`, "mirror-out-of-scope"], [`workspaces:${hex(new ObjectId())}`, "mirror-out-of-scope"]];

  test("over-long lists and over-bound cells: every Mirror is unavailable with the scope reason only; the Connect column still reads", async () => {
    const w = world([LIMITS.perCell + 1, 100, 1]);
    for (const [value, reason] of hidden(w)) {
      const out = await run(w, value);
      assert.deepEqual([...out.unavailable].sort(), [...MIRRORS].sort(), `${value}: all Mirrors unavailable`);
      for (const k of MIRRORS) assert.equal(out.unavailableReasons[k], reason, `${value}: ${k}`);
      for (const k of MIRRORS) assert.equal(Object.hasOwn(out.partial, k), false, `${value}: no partial for ${k}`);
      for (const id of w.ids) for (const k of MIRRORS) assert.equal(Object.hasOwn(out.values[id] || {}, k), false, `${value}: no value ${k}`);
      for (const id of w.ids) for (const k of MIRRORS) {
        assert.equal(Object.hasOwn(out.listTruncated?.[id] || {}, k), false, `${value}: no list-truncated for ${k}`);
        assert.equal(Object.hasOwn(out.incomplete?.[id] || {}, k), false, `${value}: no incomplete mark for ${k}`);
        assert.equal(Object.hasOwn(out.counts?.[id] || {}, k), false, `${value}: no counts for ${k}`);
      }
      // The Connect column itself is unaffected by the Mirror scope (D-35-2): its own per-cell bound is still reported.
      assert.equal(out.incomplete?.[w.ids[0]]?.client, "cell-limit", `${value}: Connect cell bound kept`);
      assert.ok(Object.keys(out.linked.client || {}).length > 0, `${value}: Connect links still resolve (linked names)`);
      assert.deepEqual(out.restricted, [], `${value}: scope is not restriction`);
    }
  });

  test("a hidden-scope answer is the same for a huge and a tiny linked set (no size oracle through the Mirror keys)", async () => {
    const big = world([LIMITS.perCell + 1], { noteChars: 5000 }), small = world([1], { noteChars: 1 });
    for (const [value] of [["off"]]) {
      const [a, b] = [await run(big, value), await run(small, value)];
      for (const out of [a, b]) {
        assert.deepEqual(Object.fromEntries(MIRRORS.map((k) => [k, out.unavailableReasons[k]])), { notes: "mirror-off", total: "mirror-off", n: "mirror-off" });
        assert.equal(MIRRORS.some((k) => Object.hasOwn(out.partial, k)), false);
      }
    }
  });
});
