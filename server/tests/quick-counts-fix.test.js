// "Counts didn't load" in Quick filters (live capture, board 100002 at bcffd41: the "Show" pseudo-column's data-key="" was asked for,
// the server refused the whole request, and one failure stopped every count). The real QuickFilters.js / ResourceApiAdapter.js /
// BoardModel.js in Node (tests/support/browser-model.js), the server's answers given by a stub. No browser, no server. Synthetic data.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { loadBrowser } = require("./support/browser-model");

const plain = (v) => JSON.parse(JSON.stringify(v));

// The panel over a real model; `answer(keys)` plays the server (resolve → { total, facets }, or throw). Scheduling is manual.
async function panel(answer, { strip = null } = {}) {
  const { window } = loadBrowser({ extra: ["QuickFilters.js"] });
  window.BoardModel.constructor("return this")().icon = () => ""; // IconLibrary.js isn't loaded: the panel's icons as empty markup
  const m = new window.BoardModel(new window.StorageService(new window.LocalAsyncAdapter()));
  await m.init();
  m.screen = "board"; m.currentBoardId = m.workspace.boards[0].id;
  m.board.columns = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "state", label: "State", type: "status", options: ["Open", "Done"] },
    { key: "memo", label: "Memo", type: "text" }, { key: "amount", label: "Amount", type: "number" }];
  m.board.records = [];
  const calls = [];
  m.storage.adapter = { facets: async (_board, { keys }) => { calls.push([...keys]); return answer([...keys]); } };
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const view = { escape: esc, attr: esc, pill: esc, cssColor: () => "#000", initials: (t) => String(t).slice(0, 2), toast() {} };
  const qf = new window.QuickFilters({ model: m, view, update() {}, root: null });
  let scheduled = 0;
  Object.assign(qf, { isOpen: () => true, panel: () => strip, refresh() {}, source: () => "server", schedule() { scheduled += 1; } });
  qf.result = { sig: "s", source: "server", total: null, facets: {}, today: null };
  const keys = qf.columns().map((c) => c.key);
  return { window, m, qf, calls, keys, scheduled: () => scheduled };
}
const ok = (keys, total = 5) => ({ total, today: null, facets: Object.fromEntries(keys.map((k) => [k, { values: [{ value: "x", count: 1 }], more: false }])) });
const fail = (window, code) => { throw new window.StorageError(window.StorageError.CODES[code], "refused"); };
// A panel strip: the "Show" pseudo-column (data-key="") and the given column elements, all in view.
const stripOf = (keys) => {
  const el = (key) => ({ dataset: { key }, getBoundingClientRect: () => ({ left: 0, right: 100 }) });
  const cols = [el(""), ...keys.map(el), { dataset: {}, getBoundingClientRect: () => ({ left: 0, right: 100 }) }];
  return { querySelector: (sel) => (sel === ".quick-cols" ? { getBoundingClientRect: () => ({ left: 0, right: 1000 }), querySelectorAll: () => cols } : null) };
};

describe("Quick filter counts: what is asked", () => {
  test("the Show column (data-key=\"\") and anything that isn't a Quick column are never asked for", async () => {
    const { qf, keys, calls } = await panel(ok);
    const strip = stripOf([keys[1], "not-a-column", keys[0], keys[1]]);
    qf.panel = () => strip;
    assert.deepEqual(plain(qf.wanted()), [keys[1], keys[0]]);
    qf.result.facets = Object.fromEntries(keys.map((k) => [k, { values: [], more: false }])); qf.result.total = 3;
    assert.deepEqual(plain(qf.wanted()), [], "only Show left in view: nothing is asked (it used to send keys=\"\")");
    await qf.fetch();
    assert.deepEqual(calls, []);
  });

  test("the adapter refuses an empty key list or an empty key before any request", async () => {
    const { window } = loadBrowser();
    const adapter = Object.create(window.ResourceApiAdapter.prototype);
    let sent = 0;
    adapter.background = async () => { sent += 1; return {}; }; adapter.budgeted = async (_k, send) => send(); adapter.boards = new Map(); adapter.resolve = (id) => id;
    for (const keys of [[], [""], ["a", ""], ["  "], undefined, ["a", null]]) {
      await assert.rejects(adapter.facets("b1", { keys }), (e) => e.code === window.StorageError.CODES.VALIDATION_ERROR, JSON.stringify(keys));
    }
    assert.equal(sent, 0, "no request");
  });
});

describe("Quick filter counts: failures stay with their columns", () => {
  test("a 400 on a batch (one column gone meanwhile): each key asked once alone; only the bad one fails; others keep counts; scheduling continues", async () => {
    let gone = null;
    const { window, qf, keys, scheduled, calls } = await panel((ks) => { if (gone && ks.includes(gone)) fail(window, "VALIDATION_ERROR"); return ok(ks); });
    gone = keys[2];
    qf.panel = () => stripOf([keys[0]]); await qf.fetch(); // first batch: one column
    qf.panel = () => stripOf([keys[1], keys[2]]); await qf.fetch(); // second batch: 400 because of keys[2]
    assert.deepEqual(plain(qf.retryQueue), [keys[1], keys[2]], "each asked again alone, not marked failed");
    await qf.fetch(); await qf.fetch(); // keys[1] alone → counts; keys[2] alone → 400 again: final
    qf.panel = () => stripOf(keys); const before = scheduled();
    assert.equal(qf.result.facets[keys[0]].failed, undefined, "kept");
    assert.equal(qf.result.facets[keys[1]].failed, undefined, "the healthy companion has its counts");
    assert.deepEqual(plain(qf.result.facets[keys[2]]), { values: [], more: false, failed: true, reason: "validation" });
    assert.equal(calls.filter((c) => c.includes(keys[2])).length, 2, "at most 2 requests with the bad key");
    assert.deepEqual(plain(calls.slice(-2)), [[keys[1]], [keys[2]]]);
    for (const k of [keys[2]]) assert.deepEqual(plain(qf.result.facets[k]), { values: [], more: false, failed: true, reason: "validation" });
    assert.equal(qf.result.total, 5); assert.equal(qf.failed, false, "the total loaded: no panel-level failure");
    assert.doesNotMatch(qf.headHtml(), /Counts didn&#39;t load|Counts didn't load/);
    const html = qf.columnHtml(qf.columns().find((c) => c.key === keys[2]), true);
    assert.match(html, /Couldn't load · <button type="button" class="link-button" data-action="qf-retry-col" data-key="[^"]+">Try again<\/button>/);
    // The rest of the columns are still asked for (scheduling didn't stop), never the failed ones.
    assert.deepEqual(plain(qf.wanted()), keys.slice(3));
    await qf.fetch(); assert.ok(scheduled() >= before);
  });

  test("validation errors are never asked again automatically; transient ones once; manual Try again; no duplicate in-flight", async () => {
    const tries = {};
    let mode = "SERVICE_UNAVAILABLE";
    const { window, qf, keys, calls } = await panel((ks) => { for (const k of ks) tries[k] = (tries[k] || 0) + 1; if (mode) fail(window, mode); return ok(ks); });
    qf.panel = () => stripOf([keys[0]]);
    await qf.fetch(); // timeout: asked again once automatically
    assert.equal(qf.result.facets[keys[0]], undefined, "cleared for one automatic retry");
    assert.deepEqual(plain(qf.retryQueue), [keys[0]], "queued for its one retry, alone");
    assert.deepEqual(plain(qf.wanted()), [], "never re-batched while queued");
    await qf.fetch(); // fails again: now marked, not asked again
    assert.equal(qf.result.facets[keys[0]].reason, "timeout"); assert.equal(qf.result.facets[keys[0]].failed, true);
    assert.deepEqual(plain(qf.wanted()), []); await qf.fetch(); assert.equal(tries[keys[0]], 2, "bounded: 1 automatic retry");
    // The total failed too (nothing loaded): the panel-level note, and no automatic loop.
    assert.equal(qf.failed, true); assert.match(qf.headHtml(), /data-action="qf-retry"/);
    // Manual Try again for that column: asked once more; not while it's already being asked.
    mode = null;
    qf.pending.set(keys[0], -1); qf.onAction("qf-retry-col", { dataset: { key: keys[0] } }); assert.equal(qf.result.facets[keys[0]].failed, true, "in flight: no duplicate");
    qf.pending.delete(keys[0]); qf.onAction("qf-retry-col", { dataset: { key: keys[0] } });
    assert.deepEqual(plain(qf.wanted()), [keys[0]]);
    await qf.fetch();
    assert.equal(qf.result.facets[keys[0]].failed, undefined); assert.equal(qf.failed, false); assert.equal(tries[keys[0]], 3);
    // Validation: never retried automatically.
    mode = "VALIDATION_ERROR";
    qf.panel = () => stripOf([keys[1]]); await qf.fetch();
    assert.equal(qf.result.facets[keys[1]].reason, "validation"); assert.deepEqual(plain(qf.wanted()), []); assert.equal(tries[keys[1]], 1);
    // Rate-limited: the adapter already asked again once; the panel doesn't add another automatic retry.
    mode = "RATE_LIMITED";
    qf.panel = () => stripOf([keys[2]]); await qf.fetch();
    assert.equal(qf.result.facets[keys[2]].reason, "rate-limited"); assert.equal(tries[keys[2]], 1);
    // Network: one automatic retry, like a timeout.
    mode = "OFFLINE";
    qf.panel = () => stripOf([keys[3]]); await qf.fetch(); await qf.fetch();
    assert.equal(qf.result.facets[keys[3]].reason, "network"); assert.equal(tries[keys[3]], 2);
    // No call ever carried an empty key or the same key twice.
    for (const c of calls) { assert.ok(c.every(Boolean)); assert.equal(new Set(c).size, c.length); }
  });

  test("an older request finishing after a signature change never releases a newer request's keys (no duplicate in flight)", async () => {
    const gates = [];
    const { qf, keys, calls, m } = await panel(() => new Promise((resolve) => gates.push(resolve)));
    qf.panel = () => stripOf([keys[0]]);
    const first = qf.fetch(); await Promise.resolve();
    assert.ok(qf.pending.has(keys[0]));
    m.board.records = [{ id: "r1", serial: "a" }]; qf.ensureCounts(); // the conditions changed: pending cleared, keys asked again
    const second = qf.fetch(); await Promise.resolve();
    assert.equal(calls.length, 2);
    gates[0](ok([keys[0]])); await first; // the OLD request ends
    assert.ok(qf.pending.has(keys[0]), "still owned by the newer request");
    assert.deepEqual(plain(qf.wanted()), [], "not asked a third time while in flight");
    gates[1](ok([keys[0]])); await second;
    assert.equal(qf.pending.has(keys[0]), false);
    assert.equal(calls.length, 2);
  });

  test("live-path regression: one key always 503 in a batch → at most 2 requests contain it; companions and the total still load", async () => {
    const bad = "state";
    const { window, qf, keys, calls, m } = await panel((ks) => { if (ks.includes(bad)) fail(window, "SERVICE_UNAVAILABLE"); return ok(ks, 24); });
    qf.panel = () => stripOf(keys);
    // Run the panel's own scheduling to rest (bounded), with a signature change part-way (the board still arriving).
    for (let i = 0; i < 30; i += 1) {
      if (i === 2) { m.board.records = [{ id: "r1", serial: "a" }]; qf.ensureCounts(); }
      const before = calls.length; await qf.fetch(); if (calls.length === before && !qf.retryQueue.length && !qf.wanted().length) break;
    }
    const withBad = calls.filter((c) => c.includes(bad)).length;
    assert.ok(withBad <= 2, `requests containing the failing key: ${withBad} (${JSON.stringify(calls)})`);
    assert.equal(qf.result.facets[bad].failed, true);
    for (const k of keys.filter((k) => k !== bad)) assert.equal(qf.result.facets[k]?.failed, undefined, `${k} has its counts`), assert.ok(qf.result.facets[k]?.values, k);
    assert.equal(qf.result.total, 24, "the total came from other columns"); assert.equal(qf.failed, false);
    assert.doesNotMatch(qf.headHtml(), /data-action="qf-retry"/);
    // Scrolling / redraws never re-send it; only Try again does (once).
    for (let i = 0; i < 3; i += 1) await qf.fetch();
    assert.equal(calls.filter((c) => c.includes(bad)).length, withBad);
    qf.onAction("qf-retry-col", { dataset: { key: bad } }); await qf.fetch();
    assert.equal(calls.filter((c) => c.includes(bad)).length, withBad + 1);
  });

  test("the panel-level note only when the total failed; a later success clears it; counts are never made from loaded rows", async () => {
    let failNext = true;
    const { window, qf, keys, m } = await panel((ks) => { if (failNext) { failNext = false; fail(window, "VALIDATION_ERROR"); } return ok(ks, 42); });
    m.board.records = [{ id: "r1", serial: "a", memo: "x" }];
    qf.panel = () => stripOf([keys[0]]); await qf.fetch();
    assert.equal(qf.failed, true); assert.match(qf.headHtml(), /Counts didn't load\. <button type="button" class="link-button" data-action="qf-retry">/);
    qf.panel = () => stripOf([keys[1]]); await qf.fetch();
    assert.equal(qf.failed, false); assert.equal(qf.result.total, 42, "the server's total, not the 1 loaded row");
    assert.doesNotMatch(qf.headHtml(), /data-action="qf-retry"/);
    assert.equal(qf.countText(keys[0], "x"), "", "a failed column shows no count (never one from loaded rows)");
  });
});
