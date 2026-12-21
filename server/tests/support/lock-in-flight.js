// TEST-ONLY helpers for the FU-LOCK-IN-FLIGHT browser tests (fu-lock-in-flight-*-browser.test.js): the real app in a headless
// browser on the Entra test server (fake MongoDB, synthetic data only — never production, never server/.env).
//
// A cell edit's save is HELD at the page's fetch (before it leaves the browser) and later released with one outcome:
//   pass    sent to the server, its answer returned                      → a late success
//   refuse  never sent; answered with the app's own JSON 400             → the server DEFINITELY didn't save it
//   lost    sent to the server (which saves it), then the answer dropped → UNKNOWN to the browser (here: it WAS saved)
//   conflict never sent; answered with the app's own JSON 409           → the server's version wins; nothing waits for Retry
// release() also takes a LIST: the n-th record write the page makes (in the order they reach its fetch) ends as the n-th outcome.
const assert = require("node:assert/strict");
const { sleep } = require("./headless-browser");

const COLUMNS = [
  { key: "serial", label: "Item", type: "text", required: true },
  { key: "status", label: "Status", type: "status", options: ["New", "Doing", "Done"] },
  { key: "notes", label: "Notes", type: "text" }
];
const OLD = "old synthetic note";

function harness(b, { base, getWorkspace }) {
  const h = {
    signIn: (oid, name, email) => b.evaluate(`(async () => {
      const f = (u, i) => (window.__realFetch || window.fetch).call(window, u, i);
      const start = await (await f("/api/v1/auth/sign-in/start", { method: "POST" })).json();
      const { token } = await (await f("/__test/id-token?oid=${oid}&name=${encodeURIComponent(name)}&email=${email}&nonce=" + start.nonce)).json();
      return (await f("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) })).status;
    })()`),
    // Always the page's REAL fetch: the hold below never touches the test's own reads and writes.
    api: (method, p, body) => b.evaluate(`(async () => { const f = (u, i) => (window.__realFetch || window.fetch).call(window, u, i); const s = await f("/api/v1/auth/session"); if (s.status !== 200) return { status: s.status, body: null, session: false }; const { csrfToken } = await s.json(); const r = await f("/api/v1${p}", { method: "${method}", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken }${body ? `, body: ${JSON.stringify(JSON.stringify(body))}` : ""} }); return { status: r.status, body: r.status === 204 ? null : await r.json().catch(() => null) }; })()`),
    sessionStatus: () => b.evaluate(`(window.__realFetch || window.fetch).call(window, "/api/v1/auth/session").then((r) => r.status)`),
    click: (sel) => b.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.click(); return true; })()`),
    // Clicks an app action the way its menu item would (the controller delegates clicks on [data-action] inside #app).
    clickAction: (action, data = {}) => b.evaluate(`(() => { const el = document.createElement("button"); el.type = "button"; Object.assign(el.dataset, ${JSON.stringify(data)}); el.dataset.action = ${JSON.stringify(action)}; el.hidden = true; document.querySelector("#app").append(el); el.click(); el.remove(); })()`),
    cellSel: (serial, key) => `tr:has([aria-label="Item: ${serial}"]) td[data-column-key="${key}"]`,
    chip: () => b.evaluate("document.querySelector('.save-state')?.dataset.state || null"),
    dialog: () => b.evaluate(`(() => { const m = document.querySelector("#overlay-root .confirm-modal"); if (!m) return null; return { title: m.querySelector("h2")?.textContent.trim(), text: m.querySelector("p")?.textContent || "", retry: !!m.querySelector('[data-action="retry-save"]:not([data-state])'), cancel: !!m.querySelector('.modal-actions [data-action="close-overlay"]'), confirm: m.querySelector(".danger-button")?.textContent.trim() }; })()`),
    confirmDialog: () => h.click("#overlay-root .confirm-modal .danger-button"),
    cancelDialog: () => h.click('#overlay-root .confirm-modal .modal-actions [data-action="close-overlay"]'),
    // The sign-in screen: its state ("signed-out" after Lock, "expired" when the server ended the session) and its text.
    gate: () => b.evaluate(`(() => { const g = document.querySelector("main.entra-login"); return g ? { state: g.dataset.state, text: g.querySelector(".entra-text")?.textContent || "" } : null; })()`),
    toasts: () => b.evaluate("document.querySelector('#toast-region')?.textContent || ''"),
    pageText: () => b.evaluate("document.body.innerText + ' ' + document.body.innerHTML"),

    async makeBoard(name) {
      const board = (await h.api("POST", `/workspaces/${getWorkspace().id}/boards`, { name, columns: COLUMNS })).body.board;
      await h.api("POST", `/boards/${board.id}/records/batch`, { records: Array.from({ length: 4 }, (_, i) => ({ values: { serial: `R-${i}`, status: "New", notes: OLD } })) });
      return board;
    },
    async openBoard(name) {
      await b.open(`${base}/`, { width: 1440, height: 900 });
      assert.ok(await b.waitFor("!!document.querySelector('#sidebar .tree-item')", 15000), "app shown");
      await b.evaluate(`[...document.querySelectorAll('#sidebar .tree-item')].find((el) => el.textContent.includes(${JSON.stringify(name)}))?.click()`);
      assert.ok(await b.waitFor("!!document.querySelector('.editable-table tbody tr td.cell')", 15000), "board loaded");
      await sleep(400);
    },
    serverNotes: async (boardId, serial = "R-2") => (await h.api("GET", `/boards/${boardId}/records?limit=50`)).body?.items.find((r) => r.values.serial === serial)?.values.notes,
    async waitServerNotes(boardId, value, ms = 10000) {
      const end = Date.now() + ms;
      while (Date.now() < end) { if ((await h.serverNotes(boardId)) === value) return true; await sleep(250); }
      return false;
    },
    records: async (boardId) => (await h.api("GET", `/boards/${boardId}/records?limit=50`)).body?.items || null,
    // Record creates that reached the SERVER for one board (its own log), for "nothing was created twice".
    serverCreates: async (boardId) => (await (await fetch(`${base}/__test/stats`)).json()).log.filter((l) => l === `POST /boards/${boardId}/records`).length,
    // Record writes that reached the SERVER (its own log of protected requests), for "nothing was sent twice".
    serverWrites: async () => (await (await fetch(`${base}/__test/stats`)).json()).log.filter((l) => /^(PATCH|PUT|DELETE) .*\/records\/[^/]+$/.test(l)).length,

    // Holds record writes (anything but GET / HEAD under /records) at the page's fetch. window.__lif: { held, released, outcome }.
    hold: () => b.evaluate(`(() => {
      window.__realFetch = window.__realFetch || window.fetch;
      let open; const gate = new Promise((r) => { open = r; });
      const o = (window.__lif = { held: 0, settled: 0, outcome: null, release: (outcome) => { o.outcome = outcome; open(); } });
      window.fetch = (u, i) => {
        const p = new URL(String(u), location.href).pathname, m = String(i?.method || "GET").toUpperCase();
        if (m === "GET" || m === "HEAD" || !/\\/records(\\/|$)/.test(p)) return window.__realFetch.call(window, u, i);
        const nth = o.held; o.held += 1;
        return gate.then(() => {
          o.settled += 1;
          const outcome = Array.isArray(o.outcome) ? o.outcome[nth] || "pass" : o.outcome;
          if (outcome === "refuse") return new Response(JSON.stringify({ error: { code: "VALIDATION_ERROR", message: "refused (test)" } }), { status: 400, headers: { "Content-Type": "application/json" } });
          if (outcome === "conflict") return new Response(JSON.stringify({ error: { code: "CONFLICT", message: "changed by someone else (test)" } }), { status: 409, headers: { "Content-Type": "application/json" } });
          if (outcome === "lost") return window.__realFetch.call(window, u, i).then(() => { throw new TypeError("Failed to fetch"); });
          return window.__realFetch.call(window, u, i);
        });
      };
    })()`),
    release: (outcome) => b.evaluate(`window.__lif.release(${JSON.stringify(outcome)})`),
    held: () => b.evaluate("window.__lif ? { held: window.__lif.held, settled: window.__lif.settled } : null"),
    unhook: () => b.evaluate("(() => { window.__lif?.release('pass'); if (window.__realFetch) window.fetch = window.__realFetch; })()").catch(() => {}),

    // Types a value into R-2's Notes and commits it with Enter; resolves once its save is held (in flight for the app).
    async editHeld(value, serial = "R-2") {
      await b.evaluate(`document.querySelector(${JSON.stringify(h.cellSel(serial, "notes") + " .cell-display")}).click()`);
      assert.ok(await b.waitFor("!!document.querySelector('td.is-editing .cell-input')", 4000), "cell editor open");
      await b.evaluate(`(() => { const i = document.querySelector('td.is-editing .cell-input'); i.value = ${JSON.stringify(value)}; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
      assert.ok(await b.waitFor("window.__lif.held >= 1", 5000), "the edit's save is on its way (held)");
    },

    // Where a marker (the typed value) is kept in this browser's storage: localStorage, sessionStorage and every IndexedDB
    // database that exists (never creates one). keys: every storage key and database name, to compare before and after.
    storage: (mark) => b.evaluate(`(async () => {
      const mark = ${JSON.stringify(mark)}, hits = [];
      for (const [n, s] of [["localStorage", localStorage], ["sessionStorage", sessionStorage]]) for (let i = 0; i < s.length; i += 1) { const k = s.key(i); if ((k + " " + s.getItem(k)).includes(mark)) hits.push(n + ":" + k); }
      const dbs = await indexedDB.databases();
      for (const d of dbs) await new Promise((done) => {
        const r = indexedDB.open(d.name);
        r.onerror = r.onblocked = () => done();
        r.onsuccess = () => {
          const db = r.result, names = [...db.objectStoreNames]; let left = names.length;
          if (!left) { db.close(); done(); return; }
          const end = () => { left -= 1; if (!left) { db.close(); done(); } };
          const tx = db.transaction(names, "readonly");
          for (const n of names) { const q = tx.objectStore(n).getAll(); q.onsuccess = () => { let text = ""; try { text = JSON.stringify(q.result); } catch { /* not JSON */ } if (text.includes(mark)) hits.push("indexedDB:" + d.name + "/" + n); end(); }; q.onerror = end; }
        };
      });
      return { hits, keys: { local: Object.keys(localStorage).sort(), session: Object.keys(sessionStorage).sort(), databases: dbs.map((d) => d.name + "@" + d.version).sort() } };
    })()`)
  };
  return h;
}

module.exports = { harness, COLUMNS, OLD };
