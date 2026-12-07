// O10 in the browser model: a record created during the conversion of a column WITH a default shows "Default pending" in
// that cell (not a blank), using the server's columnState (defaultPending + since) and the record's createdAt. Records from
// before the lock, filled cells, columns without a default and finished conversions show their normal cell.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { loadBrowser } = require("./support/browser-model");

test("BoardModel.isPendingDefault: only empty cells of records created since the lock, while a defaulted column converts", () => {
  const { window } = loadBrowser();
  const proto = window.BoardModel.prototype;
  const since = "2026-11-27T10:00:00.000Z";
  const model = (state) => ({ board: { columnState: state }, hasValue: proto.hasValue || ((v) => Array.isArray(v) ? v.length > 0 : v !== undefined && v !== null && v !== false && String(v).trim() !== "") });
  const pending = (state, row) => proto.isPendingDefault.call(model(state), row, "kind");
  const converting = { kind: { converting: true, defaultPending: true, since } };
  assert.equal(pending(converting, { createdAt: "2026-11-27T10:00:05.000Z" }), true, "created during the conversion, no cell");
  assert.equal(pending(converting, { createdAt: "2026-11-27T09:59:59.000Z" }), false, "created before the lock");
  assert.equal(pending(converting, { createdAt: "2026-11-27T10:00:05.000Z", kind: "a" }), false, "a cell with a value");
  assert.equal(pending({ kind: { converting: true, since } }, { createdAt: "2026-11-27T10:00:05.000Z" }), false, "no default: a real blank");
  assert.equal(pending({ kind: { typeChangedAt: since } }, { createdAt: "2026-11-27T10:00:05.000Z" }), false, "conversion finished");
  assert.equal(pending(null, { createdAt: "2026-11-27T10:00:05.000Z" }), false, "no conversion state");
});
