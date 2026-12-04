// A search that matches nothing on a large board, in the REAL app (headless browser, fake MongoDB), measured. With the search
// index off (as here), search text is applied to the records loaded so far while the board keeps loading its pages; the
// server's group counts don't include the text, so they must not reserve blank rows for unloaded records (that left a list
// hundreds of thousands of pixels tall with nothing in it). Covered: a definitive no-match (every page searched) shows the
// message and then Add new group, with no reserved space and the list still full height; clearing the search restores rows and
// scrolling; while pages are still loading, or after a load error, the groups stay (no early "No records match"); changing the
// text while pages are pending never hides the new text's matches; a read-only (synced) board has no Add new group.
// While such a search is still checking pages: "Searched N of M records…" (M only when the total can be trusted), which only
// grows, starts again for a new text, and gives way to matches, an error or the final message.
// Synthetic data only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path");
const { spawn } = require("child_process");
const { findBrowser, launch, sleep, freePort, waitForServer } = require("./support/headless-browser");

const BROWSER = findBrowser();
const SHOTS = process.env.JARC_TEST_SHOTS_DIR || "";
const ADMIN = "0d0d0d0d-0000-4000-8000-0000000000e3";
const COLUMNS = [{ key: "serial", label: "Name", type: "text", required: true }, { key: "state", label: "Status", type: "status", options: ["Open", "Done"] }, ...Array.from({ length: 6 }, (_, i) => ({ key: `c${i}`, label: `Column ${i}`, type: "text" }))];
const GROUPS = [{ name: "North" }, { name: "South" }, { name: "West" }];
const NO_MATCH = "zzqx-no-match-synthetic";
const LIST = ".board-view-region .table-wrap";

// Page loads of a group (/records?…group=…) are counted (__pageAsks, __inFlight, __maxInFlight) and can be held
// (window.__block / __release; __held: how many are waiting on the hold) or made to fail (window.__fail). __urls: every records
// request (pages and counts).
// __progress: each search progress text shown, in order; __progressWithRows: times it showed alongside record rows. __staleTotal: the count's total replaced (a count from before records
// were added: lower than what is loaded), so the total can't be trusted.
const GATE_JS = `(() => { if (window.__gated) return; window.__gated = true; window.__hold = null; window.__fail = false; window.__pageAsks = 0; window.__inFlight = 0; window.__maxInFlight = 0; window.__urls = []; window.__progress = []; window.__progressWithRows = 0; window.__staleTotal = null; window.__held = 0; window.__statusAnswers = 0;
  new MutationObserver(() => { const t = document.querySelector('.search-progress')?.textContent.trim(); if (t && document.querySelector('tr[data-record-context]')) window.__progressWithRows += 1; if (t && t !== window.__progress.at(-1)) window.__progress.push(t); }).observe(document.documentElement, { subtree: true, childList: true, characterData: true });
  window.__block = () => { window.__hold = new Promise((r) => { window.__release = () => { window.__hold = null; r(); }; }); };
  window.__reset = () => { window.__pageAsks = 0; window.__maxInFlight = window.__inFlight; window.__urls = []; window.__progress = []; window.__progressWithRows = 0; };
  const f = window.fetch; window.fetch = async (u, o) => { const s = String(u && u.url || u);
    if (/\\/search\\/status/.test(s)) { const r = await f(u, o); window.__statusAnswers += 1; return r; }
    if (/\\/records(\\/count)?\\?/.test(s)) window.__urls.push(decodeURIComponent(s));
    if (/\\/records\\/count\\?/.test(s) && window.__staleTotal !== null) { const r = await f(u, o), j = await r.clone().json(); if (typeof j.total === "number") j.total = window.__staleTotal; return new Response(JSON.stringify(j), { status: r.status, headers: { "Content-Type": "application/json" } }); }
    if (!(/\\/records\\?/.test(s) && /[?&]group=/.test(s))) return f(u, o);
    window.__pageAsks += 1; window.__inFlight += 1; window.__maxInFlight = Math.max(window.__maxInFlight, window.__inFlight);
    try {
      if (window.__fail) return new Response(JSON.stringify({ error: { code: "INTERNAL", message: "synthetic failure" } }), { status: 500, headers: { "Content-Type": "application/json" } });
      if (window.__hold) { window.__held += 1; try { await window.__hold; } finally { window.__held -= 1; } }
      return await f(u, o);
    } finally { window.__inFlight -= 1; } }; })()`;
// Page requests a search WITH matches may make for the steps of "a search with matches" (top, middle, end): 7, measured on the
// release before this change (223e3b7, same steps and data). With JARC_TEST_BASELINE_SITE_DIR pointing at another site, the
// same steps also run there and the counts are compared directly.
const MATCH_PAGE_CEILING = Number(process.env.JARC_TEST_MATCH_PAGE_CEILING || 7);

const MEASURE_JS = `(() => {
  const wrap = document.querySelector(${JSON.stringify(LIST)}), w = wrap?.getBoundingClientRect();
  const view = w && { top: w.top + wrap.clientTop, bottom: Math.min(w.top + wrap.clientTop + wrap.clientHeight, innerHeight) };
  const inList = (el) => { if (!el || !view) return false; const x = el.getBoundingClientRect(); return x.height > 0 && x.top >= view.top - 1 && x.bottom <= view.bottom + 1; };
  const note = document.querySelector('.board-end-actions-body .quiet-empty'), add = document.querySelector('.add-group-button[data-action="group-new"]');
  return { inner: innerHeight, list: wrap ? { top: Math.round(w.top), bottom: Math.round(w.bottom), height: Math.round(w.height), gapBelow: Math.round(innerHeight - w.bottom), maxScrollTop: wrap.scrollHeight - wrap.clientHeight } : null,
    pageOverflowY: document.documentElement.scrollHeight - document.documentElement.clientHeight,
    reserved: document.querySelectorAll('.board-view-region tr.row-reserved').length, loading: document.querySelectorAll('.board-view-region tr.rows-loading').length,
    groups: document.querySelectorAll('.board-view-region tbody.board-group').length, rows: document.querySelectorAll('tr[data-record-context]').length,
    note: note ? { visible: inList(note), bottom: Math.round(note.getBoundingClientRect().bottom) } : null,
    add: add ? { visible: inList(add), top: Math.round(add.getBoundingClientRect().top), inList: !!wrap?.contains(add) } : null,
    errorNotice: !!document.querySelector('.partial-notice'), groupNew: document.querySelectorAll('[data-action="group-new"]').length,
    indicator: (document.querySelector('.records-indicator')?.textContent || '').trim(), progress: document.querySelector('.search-progress')?.textContent.trim() || null };
})()`;

describe("Empty search on a large board: no reserved space (real app, headless browser)", { timeout: 300000, skip: BROWSER ? false : "no Chrome or Edge installed" }, () => {
  let base, b;
  const api = (method, p, body) => b.evaluate(`(async () => { const { csrfToken } = await (await fetch("/api/v1/auth/session")).json(); const r = await fetch("/api/v1${p}", { method: "${method}", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken } ${body ? `, body: ${JSON.stringify(JSON.stringify(body))}` : ""} }); return { status: r.status, body: await r.json() }; })()`);
  const shot = async (name) => { if (!SHOTS) return; fs.mkdirSync(SHOTS, { recursive: true }); const r = await b.send("Page.captureScreenshot", { format: "png" }); if (r.result?.data) fs.writeFileSync(path.join(SHOTS, `${name}.png`), Buffer.from(r.result.data, "base64")); };
  const measure = () => b.evaluate(MEASURE_JS);
  const search = (text) => b.evaluate(`(() => { const i = document.querySelector('#board-search'); i.focus(); i.value = ${JSON.stringify(text)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  // Conditions instead of fixed pauses. The search box applies its text after a short typing pause: its chip shows it then.
  const applied = (text) => b.waitFor(text ? `[...document.querySelectorAll('.filter-chip[data-key="query"]')].some((c) => c.textContent.trim() === ${JSON.stringify(`Search: ${text}`)})` : "!document.querySelector('.filter-chip[data-key=\"query\"]')", 15000);
  const frames = () => b.evaluate("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))");
  // No page request in flight (or only the held ones), then two frames for the layout.
  const settled = async (what, held = 0) => { assert.ok(await b.waitFor(`window.__inFlight === ${held} && window.__held === ${held}`, 30000), `${what}: page requests settled`); await frames(); };
  // A fresh page each time (nothing of the board loaded yet), loaded in pages like a large production board.
  const openBoard = async (name, width = 1440, height = 900, setup = "") => {
    await b.open(`${base}/`, { width, height });
    assert.ok(await b.waitFor("!!document.querySelector('#sidebar .tree-item')", 15000), "app shown");
    await b.evaluate("ResourceApiAdapter.FULL_LOAD_LIMIT = 100; ResourceApiAdapter.PAGE_SIZE = 100");
    await b.evaluate(GATE_JS);
    if (setup) await b.evaluate(setup);
    await b.evaluate(`[...document.querySelectorAll('#sidebar .tree-item')].find((el) => el.textContent.includes(${JSON.stringify(name)}))?.click()`);
    assert.ok(await b.waitFor("document.querySelectorAll('tr[data-record-context]').length > 2", 15000), `${name} opened`);
    assert.ok(await b.waitFor("/records/.test(document.querySelector('.records-indicator')?.textContent || '')", 10000), `${name} is loaded in pages (server view)`);
    // The first group's first page has arrived and nothing else is loading.
    assert.ok(await b.waitFor("window.__pageAsks > 0 && window.__inFlight === 0", 15000), `${name}: first page in`);
    await frames();
  };
  const desktopFull = (m, where) => {
    assert.ok(m.list, `${where}: the list is shown`);
    assert.ok(m.pageOverflowY <= 0, `${where}: no page scroll (${m.pageOverflowY})`);
    assert.ok(m.list.gapBelow >= 0 && m.list.gapBelow <= 16, `${where}: the list fills the window (gap below ${m.list.gapBelow}px)`);
  };

  const servers = [];
  // An in-memory server (env: e.g. the search index on, or another site), signed in, with synthetic boards. → its base URL.
  const startServer = async (env, boards) => {
    const port = await freePort(), at = `http://localhost:${port}`;
    const child = spawn(process.execPath, [path.join(__dirname, "support", "entra-server.js"), String(port)], { stdio: "ignore", env: { ...process.env, ...env } });
    servers.push(child);
    await waitForServer(at, { child });
    await signIn(at);
    const ws = (await api("POST", "/workspaces", { name: "Empty search" })).body.workspace, made = {};
    // One board per test: a board this tab has loaded in full is kept as a saved copy and opens whole (not in pages) next time.
    // "ES First" (tiny) is the board the app may open by itself at start, before the page-size limits are set.
    for (const [name, count] of boards) {
      const board = made[name] = (await api("POST", `/workspaces/${ws.id}/boards`, { name, columns: COLUMNS, groups: GROUPS })).body.board;
      const rec = (i) => ({ values: { serial: `Item ${String(i).padStart(3, "0")}`, state: i % 2 ? "Open" : "Done", c0: `v-${i}` }, groupId: board.groups[i % 3].id });
      for (let s = 0; s < count; s += 150) assert.equal((await api("POST", `/boards/${board.id}/records/batch`, { records: Array.from({ length: Math.min(150, count - s) }, (_, k) => rec(s + k)) })).status, 201);
    }
    return { base: at, boards: made };
  };
  let main;
  // Cookies on localhost are shared across ports, so moving between servers signs in again.
  async function signIn(at) {
    base = at;
    await b.open(`${base}/api/v1/health`, { width: 1280 });
    await b.evaluate(`(async () => { const start = await (await fetch("/api/v1/auth/sign-in/start", { method: "POST" })).json(); const { token } = await (await fetch("/__test/id-token?oid=${ADMIN}&name=esme&email=esme@example.invalid&admin=1&nonce=" + start.nonce)).json(); await fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) }); })()`);
  }
  const useMain = () => signIn(main.base);
  // The steps of "a search with matches" on a fresh page: top, then middle, then end. → page requests made.
  const matchSteps = async (name) => {
    await openBoard(name);
    assert.ok(await b.waitFor("window.__inFlight === 0", 10000), "idle before searching");
    await sleep(500); await b.evaluate("window.__reset()");
    await search("Item 1");
    assert.ok(await b.waitFor("[...document.querySelectorAll('tr[data-record-context]')].some((r) => r.textContent.includes('Item 1'))", 8000), "matches show");
    const before = await b.evaluate("window.__progress.length"), noneNow = (await measure()).progress === null;
    await sleep(2000);
    for (const at of ["(w.scrollHeight - w.clientHeight) / 2", "w.scrollHeight"]) { await b.evaluate(`(() => { const w = document.querySelector(${JSON.stringify(LIST)}); w.scrollTop = ${at}; })()`); await sleep(2000); }
    // Before the first match arrives this search shows nothing (the newest records come first), and then progress is right; once
    // any match is shown, never: not beside the rows, and not at the middle or the end.
    assert.equal(await b.evaluate("window.__progressWithRows"), 0, "no search progress beside matching rows, at any step");
    assert.ok(noneNow && await b.evaluate("window.__progress.length") === before, "no new search progress after the first match, at the middle or the end");
    return b.evaluate("window.__pageAsks");
  };

  before(async () => {
    b = await launch(BROWSER);
    main = await startServer({ JARC_TEST_RECORD_SEARCH: "off" }, [["ES First", 1], ["ES Big", 900], ["ES Err", 300], ["ES Text", 300], ["ES Editor", 300], ["ES Synced", 300], ["ES Match", 900], ["ES Virtual", 900], ["ES Id", 300], ["ES Stale", 300]]);
    assert.deepEqual((await api("GET", "/search/status")).body, { boardSearch: false }, "prerequisite: the search index is off (text is searched in the browser)");
  });
  after(async () => { await b?.close(); for (const s of servers) s.kill(); });

  test("while pages are still loading the groups stay; once every page is searched: message, then Add new group, no reserved space", async () => {
    await openBoard("ES Big");
    const start = await measure();
    assert.ok(start.reserved > 0, `prerequisite: unloaded rows are reserved before searching (${start.reserved})`);
    assert.ok(await b.waitFor("window.__inFlight === 0", 10000), "idle before searching");
    await b.evaluate("window.__reset()");
    await b.evaluate("window.__block()");
    await search(NO_MATCH);
    assert.ok(await applied(NO_MATCH), "the text is applied");
    assert.ok(await b.waitFor("!!document.querySelector('.search-progress')", 15000), "progress shows");
    await settled("pending", 1); // one page asked and held
    const pending = await measure();
    await shot("empty-search-pending");
    assert.ok(await b.evaluate("window.__pageAsks") > 0, "prerequisite: pages were asked for while searching");
    assert.equal(pending.reserved, 0, "no blank rows reserved for records the text isn't known to match");
    assert.ok(pending.groups >= 1 && pending.loading >= 1, `still loading: groups and their "Loading more records…" rows stay (${JSON.stringify(pending)})`);
    assert.equal(pending.note, null, "no early 'No records match' while pages are pending");
    assert.ok(pending.list.maxScrollTop < 2000, `no huge blank scroll range while loading (${pending.list.maxScrollTop})`);
    desktopFull(pending, "pending");
    assert.match(pending.progress || "", /^Searched [\d,]+ of 900 records…$/, `progress, out of the total the indicator shows (${pending.progress} | ${pending.indicator})`);
    assert.match(pending.indicator, /^900 records/, "prerequisite: the same total is already shown to this user");
    await b.evaluate("window.__release()");
    assert.ok(await b.waitFor("!!document.querySelector('.board-end-actions-body .quiet-empty')", 30000), "every page searched: No records match");
    await settled("no match");
    const m = await measure();
    const seen = await b.evaluate("window.__progress"), counts = seen.map((t) => Number(t.match(/^Searched ([\d,]+) of 900 records…$/)?.[1].replace(/,/g, "")));
    assert.ok(counts.length >= 3 && counts.every((n) => Number.isFinite(n)), `progress shown as pages arrive, always "of 900" (${JSON.stringify(seen)})`);
    assert.ok(counts.every((n, i) => !i || n >= counts[i - 1]) && counts.at(-1) > counts[0] && counts.at(-1) <= 900, `N only grows (${counts})`);
    assert.equal(m.progress, null, "no progress once searched to the end");
    await shot("empty-search-done");
    assert.equal(m.reserved, 0, "no reserved spacer");
    assert.equal(m.loading, 0, "nothing still loading");
    assert.equal(m.groups, 0, "no empty group sections");
    assert.ok(m.note?.visible, "the message is visible in the list");
    assert.ok(m.add?.visible && m.add.inList, "Add new group is visible in the list");
    assert.ok(m.add.top >= m.note.bottom - 1 && m.add.top - m.note.bottom < 40, `Add new group follows the message (${m.note.bottom} → ${m.add.top})`);
    assert.ok(m.list.maxScrollTop <= 1, `nothing to scroll (${m.list.maxScrollTop})`);
    desktopFull(m, "no match");
    const paced = await b.evaluate("({ asks: window.__pageAsks, max: window.__maxInFlight })");
    assert.ok(paced.asks >= 3 && paced.max === 1, `one page request at a time, never several groups at once (${JSON.stringify(paced)})`);
    assert.ok(!(await b.evaluate("window.__urls")).some((u) => /[?&]q=/.test(u)), "the text never reaches the server (index off)");

    // Clearing the search: rows, groups, scrolling and full height come back.
    await search("");
    assert.ok(await b.waitFor("document.querySelectorAll('tr[data-record-context]').length > 5", 10000), "rows back");
    assert.ok(await applied(""), "the search is cleared");
    await settled("cleared");
    const back = await measure();
    await shot("empty-search-cleared");
    assert.equal(back.groups, 3, "all groups back");
    assert.ok(back.list.maxScrollTop > 5000, `the list scrolls through the board again (${back.list.maxScrollTop})`);
    assert.equal(back.note, null, "no message");
    assert.equal(back.progress, null, "no progress after clearing");
    desktopFull(back, "cleared");
  });

  test("a page load error keeps the error notice and the groups (no 'No records match')", async () => {
    await openBoard("ES Err", 1280, 720);
    await b.evaluate("window.__block()");
    await search(NO_MATCH);
    assert.ok(await b.waitFor("!!document.querySelector('.search-progress')", 10000), "prerequisite: progress while a page is pending");
    await b.evaluate("window.__fail = true; window.__release()"); // the pending page arrives; the next one fails
    assert.ok(await b.waitFor("!!document.querySelector('.partial-notice')", 15000), "the existing load-error notice");
    await settled("error");
    const m = await measure();
    await shot("empty-search-error");
    assert.ok(m.groups >= 1, `groups stay (${m.groups})`);
    assert.equal(m.note, null, "no 'No records match' after an error");
    assert.equal(m.progress, null, "the error replaces the progress (no stale count)");
    assert.equal(m.reserved, 0, "no reserved blank rows");
  });

  test("changing the text while pages are pending: the new text's matches show and stay", async () => {
    await openBoard("ES Text", 1280, 720);
    await b.evaluate("window.__block()");
    await search(NO_MATCH);
    assert.ok(await applied(NO_MATCH), "A is applied");
    assert.ok(await b.waitFor("!!document.querySelector('.search-progress')", 15000), "A: progress shows");
    await settled("A pending", 1); // A's next page asked and held
    const a = (await measure()).progress;
    assert.match(a || "", /^Searched [\d,]+ of 300 records…$/, `A: progress while its page is pending (${a})`);
    // Another text with no match while the same page is pending: its progress starts again from the records loaded here (all
    // checked against the new text at once), nothing carried over or added from A's.
    await search(`${NO_MATCH}-other`);
    assert.ok(await applied(`${NO_MATCH}-other`), "A2 is applied");
    await settled("A2 pending", 1); // the same page still held
    assert.equal((await measure()).progress, a, "A2: the loaded records checked against the new text, not A's count plus more");
    await search("Item 00");
    assert.ok(await b.waitFor("[...document.querySelectorAll('tr[data-record-context]')].some((r) => r.textContent.includes('Item 00'))", 5000), "B's matches show");
    assert.equal((await measure()).progress, null, "B (matches shown): no progress");
    await b.evaluate("window.__release()");
    // The held page and every page after it have arrived (nothing is left to load, so nothing is left to reserve).
    assert.ok(await b.waitFor("window.__held === 0 && window.__inFlight === 0 && !document.querySelector('tr.rows-loading')", 30000), "B: every page arrived");
    await settled("B, held pages arrived");
    const m = await measure();
    assert.ok(m.rows >= 3, `B's matches stay after the held pages arrive (${m.rows})`);
    assert.equal(m.note, null, "A's (empty) result never hides B's matches");
    assert.equal(m.reserved, 0, "no reserved blank rows while text is searched here");
    assert.equal(m.progress, null, "B: still no progress");
    assert.deepEqual(await b.evaluate("window.__progress.filter((t) => !t.startsWith('Searched '))"), [], "only progress texts recorded");
  });

  test("group creation: an editor gets Add new group after the message; a read-only (synced) board gets none", async () => {
    await openBoard("ES Editor", 1280, 720);
    await search(NO_MATCH);
    assert.ok(await b.waitFor("!!document.querySelector('.board-end-actions-body .quiet-empty')", 30000), "editor: No records match");
    assert.ok((await measure()).add?.visible, "editor: Add new group visible");
    const added = await b.send("Page.addScriptToEvaluateOnNewDocument", { source: `(() => { const P = JSON.parse; const mark = (o, d) => { if (!o || typeof o !== "object" || d > 8) return; if (Array.isArray(o)) { o.forEach((x) => mark(x, d + 1)); return; } if (o.name === "ES Synced" && Array.isArray(o.columns)) o.source = { provider: "monday", sourceBoardId: "synthetic-2", readOnly: true }; for (const k of Object.keys(o)) mark(o[k], d + 1); }; JSON.parse = function (t, r) { const v = P.call(this, t, r); if (typeof t === "string" && t.includes("ES Synced")) mark(v, 0); return v; }; })()` });
    try {
      await openBoard("ES Synced", 1280, 720);
      assert.ok(await b.evaluate("!!document.querySelector('.readonly-banner')"), "prerequisite: read-only");
      await search(NO_MATCH);
      assert.ok(await b.waitFor("!!document.querySelector('.board-end-actions-body .quiet-empty')", 30000), "read-only: No records match");
      const m = await measure();
      await shot("empty-search-readonly");
      assert.equal(m.groupNew, 0, "no group-new action on a read-only board");
      assert.equal(m.reserved, 0);
    } finally { if (added.result?.identifier) await b.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: added.result.identifier }); }
  });

  test("a search with matches: real results virtualize, and no more page requests than before this change", async () => {
    await openBoard("ES Virtual");
    await search("Item");
    assert.ok(await b.waitFor("document.querySelectorAll('tr[data-record-context]').length > 5", 8000), "matches show");
    await settled("virtual");
    const m = await measure();
    assert.ok(m.reserved > 0, `rows are still reserved for the unloaded matches (${m.reserved})`);
    assert.ok(m.rows > 5 && m.rows <= 150, `only the rows near the view are drawn (${m.rows})`);
    assert.equal(m.note, null);
    assert.equal(m.progress, null, "no search progress while matches are shown");
    const asks = await matchSteps("ES Match");
    assert.ok(!(await b.evaluate("window.__urls")).some((u) => /[?&]q=/.test(u)), "the text never reaches the server (index off)");
    if (MATCH_PAGE_CEILING) assert.ok(asks <= MATCH_PAGE_CEILING, `page requests ${asks} ≤ ${MATCH_PAGE_CEILING} (223e3b7)`);
    if (process.env.JARC_TEST_BASELINE_SITE_DIR) {
      const before = await startServer({ JARC_TEST_RECORD_SEARCH: "off", JARC_TEST_SITE_DIR: process.env.JARC_TEST_BASELINE_SITE_DIR }, [["ES First", 1], ["ES Match", 900]]);
      try { const was = await matchSteps("ES Match"); console.log(`# page requests with matches: ${asks} now, ${was} on the baseline site`); assert.ok(asks <= was, `page requests ${asks} ≤ baseline ${was}`); } finally { await useMain(); }
    } else console.log(`# page requests with matches: ${asks}`);
  });

  // The only way a server view has pages to load is with its count in (no count: nothing is asked for, and no progress shows), so
  // a total that can't be trusted is one that disagrees with the records already loaded: a count from before records were added.
  // Built here by lowering the count's total in the browser (group counts, and so the pages, unchanged).
  test("progress without a total when the count can't be trusted: 'Searched N records…'", async () => {
    await openBoard("ES Stale", 1280, 720, "window.__staleTotal = 40");
    assert.match((await measure()).indicator, /^40 records/, "prerequisite: the (stale) count is in");
    assert.ok(await b.waitFor("window.__inFlight === 0", 10000)); await b.evaluate("window.__reset()");
    await b.evaluate("window.__block()");
    await search(NO_MATCH);
    assert.ok(await b.waitFor("!!document.querySelector('.search-progress')", 10000), "progress while a page is pending");
    const p = (await measure()).progress, n = Number(p.match(/^Searched ([\d,]+) records…$/)?.[1].replace(/,/g, ""));
    assert.ok(n > 40, `N (${p}) is more than the stale total, and no "of" is shown`);
    await b.evaluate("window.__release()");
    assert.ok(await b.waitFor("!!document.querySelector('.board-end-actions-body .quiet-empty')", 30000), "every page searched: No records match");
    const seen = await b.evaluate("window.__progress");
    assert.ok(seen.length >= 1 && seen.every((t) => /^Searched [\d,]+ records…$/.test(t)), `never "of 40" (${JSON.stringify(seen)})`);
    assert.equal(await b.evaluate("window.__maxInFlight"), 1, "still one page at a time");
  });

  test("a Record ID search is still answered by the server, as before", async () => {
    await openBoard("ES Id", 1280, 720); // on this server's page first: api() asks the page's own server
    const items = (await api("GET", `/boards/${main.boards["ES Id"].id}/records?limit=100`)).body.items, id = String(items.at(-1).id), serial = items.at(-1).values.serial;
    assert.match(id, /^[0-9a-f]{24}$/i, "prerequisite: a Record ID");
    assert.ok(await b.waitFor("window.__inFlight === 0", 10000)); await b.evaluate("window.__reset()");
    await search(id);
    assert.ok(await b.waitFor(`(() => { const r = document.querySelectorAll('tr[data-record-context]'); return r.length === 1 && r[0].textContent.includes(${JSON.stringify(serial)}); })()`, 10000), "the record is found and shown alone");
    const urls = await b.evaluate("window.__urls");
    assert.ok(urls.some((u) => /\/records\/count\?/.test(u) && u.includes(id.toLowerCase())), "the count is asked with the Record ID rule");
    assert.ok(!urls.some((u) => /[?&]q=/.test(u)), "no text search");
    assert.equal((await measure()).note, null, "no 'No records match'");
  });

  test("with the search index on, the server searches the text, as before", async () => {
    const on = await startServer({ JARC_TEST_RECORD_SEARCH: "on" }, [["ES First", 1], ["ES Indexed", 300]]);
    try {
      assert.ok(await b.waitFor("fetch('/api/v1/search/status').then((r) => r.json()).then((s) => s.boardSearch === true)", 15000), "prerequisite: the index is on");
      await openBoard("ES Indexed", 1280, 720);
      // The app asks whether the index is on when it opens a board in pages; a search typed before the answer stays local.
      assert.ok(await b.waitFor("window.__statusAnswers > 0", 15000), "the app has its answer: the index is on");
      await frames();
      await b.evaluate("window.__reset()");
      await search(NO_MATCH);
      assert.ok(await b.waitFor("!!document.querySelector('.empty-state')", 15000), "the existing 'No records match this view' block");
      assert.ok((await b.evaluate("window.__urls")).some((u) => /[?&]q=/.test(u)), "the text is sent to the server");
      assert.equal((await measure()).reserved, 0);
      await search("Item 1");
      assert.ok(await b.waitFor("[...document.querySelectorAll('tr[data-record-context]')].some((r) => r.textContent.includes('Item 1'))", 10000), "matches show");
      assert.equal(await b.evaluate("document.querySelector('.board-end-actions-body .quiet-empty')"), null);
    } finally { await useMain(); void on; }
  });
});
