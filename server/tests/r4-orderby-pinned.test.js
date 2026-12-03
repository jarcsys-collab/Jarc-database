// R4 regression (toolbar-t3-perf-real, toolbar-t3-rollback-real, toolbar-t3-perf at 18,000 records): the records list's
// "requested order" signature (review 34 P5, cursors restart when a conversion pauses / restores a sort) validated the raw orderBy
// WITHOUT the pinned-first allowance, so pinned + four levels (what the browser sends for a four-level view) was refused with 400
// "orderBy must list 1 to 4 columns" although orderByForBoard accepts it. The limits themselves are unchanged and stay enforced.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const V = require("../src/validation/resources");
const F = require("../src/domain/record-filter");

const board = { id: "b1", columns: [{ key: "serial", label: "Item", type: "text" }, { key: "state", label: "State", type: "status", options: ["Open", "Done"] },
  { key: "prio", label: "Priority", type: "priority" }, { key: "qty", label: "Qty", type: "number" }, { key: "due", label: "Due", type: "date" }], groups: [] };
const FOUR = [{ key: "state", dir: "asc" }, { key: "prio", dir: "desc" }, { key: "qty", dir: "asc" }, { key: "serial", dir: "desc" }];
const PINNED = { key: "pinned", dir: "desc" };
const list = (orderBy, extra = {}) => V.recordListQuery({ orderBy: JSON.stringify(orderBy), ...extra }, board);

describe("records list: pinned + four sort levels (R4 requested-order signature)", () => {
  test("pinned + 4 levels is accepted; the server order and the requested signature both keep all five", () => {
    const q = list([PINNED, ...FOUR]);
    assert.deepEqual(q.filtered.orderBy.map((s) => s.key), ["pinned", "state", "prio", "qty", "serial"]);
    assert.equal(q.filtered.requested, "pinned:desc,state:asc,prio:desc,qty:asc,serial:desc");
  });
  test("limits unchanged: 5 levels without pinned, pinned + 5, pinned not first, and an empty order are refused", () => {
    assert.throws(() => list([...FOUR, { key: "due", dir: "asc" }]), /1 to 4/);
    assert.throws(() => list([PINNED, ...FOUR, { key: "due", dir: "asc" }]), /1 to 4/);
    assert.throws(() => list([...FOUR, PINNED]), /1 to 4/);
    assert.throws(() => list([]), /1 to 4/);
    assert.throws(() => F.cleanOrderBy([PINNED, ...FOUR]), /1 to 4/, "a saved view's orderBy (no pinnedFirst) stays at four");
  });
  test("the next page of a pinned + 4 list continues from its cursor (no 400, no restart)", () => {
    const first = list([PINNED, ...FOUR]);
    const doc = { _id: new ObjectId(), pinned: false, values: { state: "Done", prio: "High", qty: 3, serial: "L00042" } };
    const cursor = F.encodeCursor(first.filtered.orderBy, doc, null, first.filtered.requested);
    const next = list([PINNED, ...FOUR], { cursor });
    assert.equal(next.filtered.after.restart, undefined);
    assert.equal(next.filtered.after.id.toHexString ? next.filtered.after.id.toHexString() : String(next.filtered.after.id), doc._id.toHexString());
  });
  test("a cursor from another order is still refused (400), not silently restarted", () => {
    const other = list([PINNED, ...FOUR.slice(0, 3)]);
    const doc = { _id: new ObjectId(), pinned: false, values: { state: "Done", prio: "High", qty: 3 } };
    const cursor = F.encodeCursor(other.filtered.orderBy, doc, null, other.filtered.requested);
    assert.throws(() => list([PINNED, ...FOUR], { cursor }), /cursor is not valid/);
  });
});
