// TEST-ONLY: records moved to another board while a request fails, in the REAL app (headless browser, fake MongoDB, synthetic data
// only). A move is a copy on the other board and then a delete here. Each scenario breaks one of the two requests, then clicks the save
// status and every Retry three times, then loads the page again. What is stored on BOTH boards is read from the server at each step.
//
//   phase:   "copy" | "delete"      the request that fails (the first of its kind)
//   how:     "lost"                 it never reaches the server
//            "unanswered"           the server does it, and its answer is lost
//   lasting: "moment"               only that request fails
//            "down"                 every request fails from then on, until the test brings the connection back
//   by:      "clicks" | "nobody"    three clicks on the save status and Retry, or nobody touches anything for 12 s
//   records: 1 | 2                  one record (its menu) or two (selected, Move to)
//
// Always required: a record is never on neither board; never twice on one board; a click never adds a copy or takes the last one;
// loading the page again changes nothing on the server and shows what is stored. Each scenario adds what it must end as (expect).
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { spawn } = require("child_process");
const { findBrowser, launch, sleep, freePort, waitForServer } = require("./headless-browser");
const BROWSER = findBrowser(), ANA = "0d0d0d0d-0000-4000-8000-0000000005a2";
const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "notes", label: "Notes", type: "text" }];
const MOVED = ["Move-me", "Move-too"], q = JSON.stringify;

function interruptedMoves(title, scenarios) {
  describe(title, { timeout: 560000, skip: BROWSER ? false : "no Chrome or Edge installed" }, () => {
    let server, base, b, ws, n = 0;
    const api = (method, p, body) => b.evaluate(`(async () => { const real = window.__real || window.fetch, csrf = (await (await real("/api/v1/auth/session")).json()).csrfToken; const r = await real("/api/v1" + ${q(p)}, { method: ${q(method)}, headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf || "" }, ${body ? `body: ${q(JSON.stringify(body))}` : ""} }); return { status: r.status, body: await r.json().catch(() => null) }; })()`);
    const click = (selector) => b.evaluate(`(() => { const el = document.querySelector(${q(selector)}); if (!el) return false; el.click(); return true; })()`);
    const status = () => b.evaluate("(() => { const s = document.querySelector('.save-state'); return { state: s?.dataset.state, text: s?.textContent.trim() }; })()");
    const names = async (board) => (await api("GET", `/boards/${board.id}/records?limit=50`)).body.items.map((r) => `${r.values.serial}:${r.values.notes}`).sort();
    const stored = async (from, to) => ({ from: await names(from), to: await names(to) });
    const count = (list, name) => list.filter((x) => x === `${name}:n-${name}`).length;
    const shown = () => b.evaluate(`[...document.querySelectorAll('tr[data-record-context] [aria-label^="Item: "]')].map((el) => el.getAttribute("aria-label").slice(6)).sort()`);

    before(async () => {
      const port = await freePort(); base = `http://localhost:${port}`;
      server = spawn(process.execPath, [path.join(__dirname, "entra-server.js"), String(port)], { stdio: "ignore" });
      await waitForServer(base, { child: server }); b = await launch(BROWSER);
      await b.open(`${base}/api/v1/health`, { width: 1280 });
      assert.equal(await b.evaluate(`(async () => { const start = await (await fetch("/api/v1/auth/sign-in/start", { method: "POST" })).json(); const { token } = await (await fetch("/__test/id-token?oid=${ANA}&name=ana&email=ana@example.invalid&admin=1&nonce=" + encodeURIComponent(start.nonce))).json(); return (await fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) })).status; })()`), 201, "signed in");
      ws = (await api("POST", "/workspaces", { name: "Moves" })).body.workspace;
    });
    after(async () => { await b?.close(); server?.kill(); });

    for (const s of scenarios) {
      const { phase, how, lasting, by, records = 1, expect } = s, moved = MOVED.slice(0, records);
      test(`${records === 1 ? "one record" : "two records"}: the ${phase} is ${how === "lost" ? "lost on the way" : "done but its answer is lost"} (${lasting === "down" ? "the connection stays down, then comes back" : "only that request fails"}); ${by === "nobody" ? "nobody touches it" : "three clicks on the save status and Retry"}; then the page is loaded again`, async (t) => {
        const tag = `${(n += 1)} ${phase} ${how}`, start = ["Keep-1", ...MOVED];
        const make = async (name, list) => { const board = (await api("POST", `/workspaces/${ws.id}/boards`, { name, columns: COLUMNS, groups: [{ name: "North" }] })).body.board; for (const x of list) assert.equal((await api("POST", `/boards/${board.id}/records`, { values: { serial: x, notes: `n-${x}` }, groupId: board.groups[0].id })).status, 201); return board; };
        const from = await make(`From ${tag}`, start), to = await make(`To ${tag}`, ["There-1"]);
        await b.open(`${base}/`, { width: 1440, height: 900 });
        assert.ok(await b.waitFor("!!document.querySelector('#sidebar .tree-item')", 15000), "TEST SETUP: app shown");
        await b.evaluate(`[...document.querySelectorAll('#sidebar .tree-item')].find((el) => el.textContent.includes(${q(`From ${tag}`)}))?.click()`);
        assert.ok(await b.waitFor("document.querySelectorAll('tr[data-record-context]').length === 3", 15000), "TEST SETUP: board shown");
        assert.ok(await b.waitFor("document.querySelector('.save-state')?.dataset.state === 'live'", 15000), "TEST SETUP: live updates on"); await sleep(300);
        // The copy: POST …/records or …/records/batch. The delete: DELETE /records/<id> or POST …/records/delete.
        await b.evaluate(`(() => { window.__real = window.fetch; window.__log = []; window.__down = false; window.__hit = false;
          const is = { copy: (m, p) => m === "POST" && /\\/records(\\/batch)?$/.test(p), delete: (m, p) => (m === "DELETE" && /\\/records\\/[^/]+$/.test(p)) || (m === "POST" && /\\/records\\/delete$/.test(p)) }[${q(phase)}];
          window.fetch = async (u, i) => { const url = new URL(String(u), location.href), m = String(i?.method || "GET").toUpperCase();
            if (m !== "GET") window.__log.push(m + " " + url.pathname.replace("/api/v1", "") + (window.__down ? " (connection down)" : ""));
            if (!window.__hit && !window.__down && is(m, url.pathname)) { window.__hit = true; if (${q(lasting)} === "down") window.__down = true; if (${q(how)} === "unanswered") await (await window.__real.call(window, u, i)).text(); throw new TypeError("Failed to fetch"); }
            if (window.__down) throw new TypeError("Failed to fetch"); return window.__real.call(window, u, i); }; })()`);
        if (records === 1) {
          const row = `tr[data-record-context]:has([aria-label="Item: Move-me"])`;
          assert.ok(await click(`${row} [data-action="record-menu"]`)); assert.ok(await b.waitFor(`!!document.querySelector('#overlay-root [data-action="move-record-board"]')`, 5000), "TEST SETUP: record menu");
          await click('#overlay-root [data-action="move-record-board"]'); assert.ok(await b.waitFor(`!!document.querySelector('#overlay-root [data-action="confirm-move-record"][data-board="${to.id}"]')`, 5000), "TEST SETUP: boards listed");
          await click(`#overlay-root [data-action="confirm-move-record"][data-board="${to.id}"]`);
        } else {
          for (const name of moved) assert.ok(await click(`input[data-action="select"][aria-label="Select ${name}"]`), "TEST SETUP: row selected");
          assert.ok(await b.waitFor(`!!document.querySelector('[data-action="bulk-move"]')`, 5000), "TEST SETUP: selection bar"); await click('[data-action="bulk-move"]');
          assert.ok(await b.waitFor(`!!document.querySelector('[data-action="apply-bulk-move"][data-board="${to.id}"]:not([disabled])')`, 5000), "TEST SETUP: boards listed"); await click(`[data-action="apply-bulk-move"][data-board="${to.id}"]`);
        }
        assert.ok(await b.waitFor("window.__hit", 10000), `TEST SETUP: the ${phase} was being sent when it failed`); await sleep(1800);

        const seen = [], look = async (when) => { const x = { when, ...(await stored(from, to)), status: await status() }; seen.push(x); t.diagnostic(q(x)); return x; };
        // Never on neither board; never twice on one board; the records that weren't moved are untouched.
        const safe = (x) => { for (const name of moved) { const f = count(x.from, name), g = count(x.to, name); assert.ok(f + g >= 1, `${x.when}: “${name}” is on NEITHER board (lost)`); assert.ok(f <= 1 && g <= 1, `${x.when}: “${name}” is ${f} times on the first board and ${g} times on the other`); } assert.equal(count(x.from, "Keep-1"), 1, `${x.when}: an untouched record`); assert.equal(count(x.to, "There-1"), 1, `${x.when}: an untouched record`); };
        const total = (x) => moved.reduce((sum, name) => sum + count(x.from, name) + count(x.to, name), 0);
        const first = await look("the request failed"); safe(first);
        const mark = await b.evaluate("window.__log.length");
        if (lasting === "down") await b.evaluate(`window.__down = false; window.dispatchEvent(new Event("online"));`);
        if (by === "nobody") { await sleep(12000); safe(await look("12 s later, untouched")); }
        else for (let round = 1; round <= 3; round += 1) {
          await sleep(300); await click(".save-state"); await sleep(250);
          await b.evaluate(`[...document.querySelectorAll('#toast-region button')].filter((el) => /^(Retry|Check)$/.test(el.textContent.trim())).forEach((el) => el.click())`);
          await b.waitFor(`!["saving", "checking"].includes(document.querySelector(".save-state")?.dataset.state)`, 20000); await sleep(1500);
          const x = await look(`click ${round}`); safe(x);
          assert.ok(total(x) <= total(seen.at(-2)), `click ${round} added a copy: ${q(x)}`);
          if (round === 3) x.review = await b.evaluate("document.querySelector('#overlay-root .unsaved-creates')?.textContent.slice(0, 900) || ''");
          await click('#overlay-root [data-action="close-overlay"]');
        }
        const end = seen.at(-1), sent = await b.evaluate(`window.__log.slice(${mark})`), messages = await b.evaluate("document.querySelector('#toast-region')?.textContent.slice(0, 700)");
        t.diagnostic(`sent after the failure: ${q(sent)}`); t.diagnostic(`messages: ${q(messages)}`); if (end.review !== undefined) t.diagnostic(`Review: ${q(end.review)}`);
        const places = moved.map((name) => `${count(end.from, name)}${count(end.to, name)}`); // "10" still here, "01" moved, "11" on both
        // On both boards (a copy JARC can't tell is there, or couldn't take back): the person is told; JARC never says all is saved.
        if (places.includes("11") || first.status.state === "unconfirmed") assert.ok(!["saved", "live"].includes(end.status.state) || /Review|Couldn't confirm/.test(end.status.text), `on both boards or unconfirmed, and the status says all is well: ${q(end.status)}`);
        if (expect) expect({ assert, first, end, sent, places, moved, messages });

        // The page loaded again: nothing is sent by itself, the server holds the same, and both boards show what is stored.
        const stats = async () => (await b.evaluate(`(async () => (await (window.__real || window.fetch)("/__test/stats")).json())()`));
        const before = (await stats()).log.length;
        await b.open(`${base}/`, { width: 1440, height: 900 });
        assert.ok(await b.waitFor("!!document.querySelector('#sidebar .tree-item')", 15000), "the app is shown again"); await sleep(3000);
        const again = { when: "the page loaded again", ...(await stored(from, to)) }; t.diagnostic(q(again)); safe(again);
        assert.deepEqual([again.from, again.to], [end.from, end.to], "loading the page again changed nothing on the server");
        const writes = (await stats()).log.slice(before).filter((x) => !/^GET /.test(x) && !/\/auth\//.test(x)); assert.deepEqual(writes, [], "nothing was sent by itself after loading the page again");
        for (const [board, list] of [[`From ${tag}`, again.from], [`To ${tag}`, again.to]]) {
          await b.evaluate(`[...document.querySelectorAll('#sidebar .tree-item')].find((el) => el.textContent.includes(${q(board)}))?.click()`);
          assert.ok(await b.waitFor(`document.querySelectorAll('tr[data-record-context]').length === ${list.length}`, 15000), `${board}: ${list.length} rows shown after loading again`); await sleep(400);
          assert.deepEqual(await shown(), list.map((x) => x.split(":")[0]).sort(), `${board} shows what is stored`);
        }
      });
    }
  });
}
module.exports = { interruptedMoves };
