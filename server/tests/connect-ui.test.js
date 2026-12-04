// One-way Connect in the REAL app (stream D, doc 25 §11 / §20.6): the linked-record picker (search, Load more, keyboard, locked
// "Unavailable record" rows without names or IDs, archived records not selectable, the 100-link notice, one vs several), chips
// (archived struck through, deleted never a chip), the linked-record drawer, the delete warning + "N links removed", the browser's
// move switched to the server move route (and its refusal toast), the broken column after its linked board is deleted — and with
// JARC_FEATURE_CONNECT_BOARDS off none of it is offered (switch-off proof on the same data).
// ONE headless browser at a time; every control is checked with tests/support/interactable.js (real visibility, size, viewport,
// clipping, obstruction, focus) and driven with real DevTools clicks / keys; desktop + 390 px phone, light + dark.
// Needs the local test MongoDB (127.0.0.1:27027 replica set, throwaway jarc_migration_test_* database, removed afterwards; never
// server/.env) for the relationship transactions; skipped without it or without Chrome / Edge. Synthetic data only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const express = require("express");
const { MongoClient, ObjectId } = require("mongodb");
const { createApp } = require("../src/app");
const { MemoryStateRepository } = require("../src/repositories/memory-state-repository");
const { MongoConnection } = require("../src/db/connection");
const { ensureDatabase } = require("../src/db/bootstrap");
const { createDataLayer } = require("../src/data-layer");
const { MemoryFileStore } = require("../src/files/file-store");
const { createEntraVerifier } = require("../src/auth/entra-token");
const { RecordLinkStatus, ensureRecordLinks } = require("../src/relations/record-links");
const LC = require("../src/relations/link-cleanup");
const { createTokenIssuer } = require("./support/entra-tokens");
const W = require("./support/connect-cleanup-world");
const { findBrowser, launch, sleep, freePort } = require("./support/headless-browser");
const { verifyControl, checkInteractable, realClick, summary } = require("./support/interactable");

const BROWSER = findBrowser();
const OIDS = { admin: "0f0f0f0f-0000-4000-8000-0000000000d1", mia: "0f0f0f0f-0000-4000-8000-0000000000d2" };
const DESKTOP = { width: 1440, height: 900 }, PHONE = { width: 390, height: 844 };
const row = (name) => `[...document.querySelectorAll('tr[data-record-context]')].find((t) => t.querySelector('[aria-label^="Project: ${name}"]'))`;
const rowSel = (name) => `tr[data-record-context]:has([aria-label^="Project: ${name}"])`;
const HEX = /\b[0-9a-f]{24}\b/;

describe("Connect UI (stream D) in the real app: picker, chips, drawer, deletes, moves, broken; switch off hides it", { concurrency: false, skip: BROWSER ? false : "no Chrome or Edge installed" }, async () => {
  const uri = W.localUri();
  if (!uri || !(await W.portOpen())) { test("local test instance not running: SKIPPED, nothing proven here", { skip: true }, () => {}); return; }
  assert.match(uri, /^mongodb:\/\/[^@]+@127\.0\.0\.1:27027\//, "never anything but this machine");

  let client, dbName, server, base, b, on, off, current, ids = {}, boards = {}, miaLockBefore = null;
  const requests = [];
  const page = () => ({ evaluate: (e) => b.evaluate(e), send: (m, p) => b.send(m, p) });
  const signIn = (who, isAdmin = false) => b.evaluate(`(async () => {
    const start = await (await fetch("/api/v1/auth/sign-in/start", { method: "POST" })).json();
    const { token } = await (await fetch("/__test/id-token?oid=${OIDS[who]}&name=${who}&email=${who}@example.invalid&admin=${isAdmin ? 1 : 0}&nonce=" + start.nonce)).json();
    await fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) });
  })()`);
  const api = (method, p, body) => b.evaluate(`(async () => { const { csrfToken } = await (await fetch("/api/v1/auth/session")).json(); const r = await fetch("/api/v1${p}", { method: "${method}", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken } ${body ? `, body: ${JSON.stringify(JSON.stringify(body))}` : ""} }); const t = await r.text(); return { status: r.status, body: t ? JSON.parse(t) : null }; })()`);
  const freshBrowser = async (who, isAdmin) => { await b?.close(); b = await launch(BROWSER); await b.open(`${base}/api/v1/health`, { width: 1440 }); await signIn(who, isAdmin); };
  const openBoard = async (name, { viewport = DESKTOP, theme = "light" } = {}) => {
    await b.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }, { name: "prefers-color-scheme", value: theme }] });
    await b.open(`${base}/boards/${boards[name].id}`, viewport);
    assert.ok(await b.waitFor("document.querySelectorAll('tr[data-record-context]').length > 0", 20000), `${name}: rows`);
    await b.evaluate(`(() => { const d = document.documentElement, t = ${JSON.stringify(theme)}; d.dataset.theme = t; new MutationObserver(() => { if (d.dataset.theme !== t) d.dataset.theme = t; }).observe(d, { attributes: true, attributeFilter: ["data-theme"] }); })()`);
    await sleep(250);
  };
  // On a failed wait: what the page asked for (/related, records) and what Alpha's cells hold — names and statuses only.
  const diag = async () => JSON.stringify(await b.evaluate(`({ related: performance.getEntriesByType('resource').filter((e) => /\\/related|\\/records\\?|\\/features/.test(e.name)).map((e) => [e.name.replace(location.origin, '').slice(0, 90), Math.round(e.startTime), Math.round(e.duration), e.responseStatus]), marker: window.__related || null, events: window.__events || null, now: Math.round(performance.now()), alpha: (${row("Alpha")})?.querySelector('td[data-column-key=client]')?.outerHTML?.slice(0, 400) || 'no row', total: (${row("Alpha")})?.querySelector('td[data-column-key=total]')?.outerHTML?.slice(0, 300) || 'no row', toasts: [...document.querySelectorAll('.toast')].map((t) => t.textContent.trim()) })`));
  const toasts = () => b.evaluate("[...document.querySelectorAll('.toast')].map((t) => t.textContent.replace(/\\s+/g, ' ').trim()).join(' | ')");
  const waitToast = (re, ms = 8000) => b.waitFor(`[...document.querySelectorAll('.toast')].some((t) => ${re}.test(t.textContent))`, ms);
  const ok = (r, what) => assert.equal(r.ok, true, `${what}: ${JSON.stringify(summary(r))}`);
  const record = async (id) => (await client.db(dbName).collection("records").findOne({ _id: new ObjectId(id) }));
  // A menu command (row menu / column menu item) by its action, as the menu's own button sends it.
  const clickAction = (action, data = {}) => b.evaluate(`(() => { const btn = document.createElement('button'); btn.dataset.action = ${JSON.stringify(action)}; Object.assign(btn.dataset, ${JSON.stringify(data)}); btn.hidden = true; document.querySelector('.board-view-region').append(btn); btn.click(); btn.remove(); })()`);
  const openCellPicker = async (name, key = "client", viewport = DESKTOP) => {
    const sel = `${rowSel(name)} td[data-column-key=${key}] .cell-display`;
    if (viewport.width >= 768) {
      const r = await verifyControl(page(), sel, { click: true, expect: "!!document.querySelector('.connect-picker')", closeWith: null, focus: true });
      ok(r, `${name} ${key}: the Connect cell opens the picker`);
    } else {
      // A phone shows part of the cell beside the sticky first column (the table scrolls sideways): tap the part that shows, as a
      // finger would; the browser's own hit test decides what gets the tap.
      const at = await b.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); el.scrollIntoView({ block: "center", inline: "nearest" }); const r = el.getBoundingClientRect(), wrap = el.closest('.table-wrap').getBoundingClientRect(), sticky = el.closest('tr').querySelector('td').getBoundingClientRect(); const left = Math.max(r.left, sticky.right, wrap.left), right = Math.min(r.right, wrap.right, innerWidth); return right - left > 12 ? { x: (left + right) / 2, y: r.top + r.height / 2 } : null; })()`);
      assert.ok(at, `${name} ${key}: part of the cell shows on the phone`);
      await b.tap(at.x, at.y);
      assert.ok(await b.waitFor("!!document.querySelector('.connect-picker')", 5000), `${name} ${key}: the tap opens the picker`);
    }
    const arrived = await b.waitFor("!!document.querySelector('.connect-picker .relation-count') && !/Searching/.test(document.querySelector('.connect-picker .relation-results').textContent)", 8000);
    assert.ok(arrived, arrived ? "" : `results arrive — picker: ${String(await b.evaluate("document.querySelector('.connect-picker')?.innerText || 'none'")).slice(0, 400)}`);
  };

  before(async () => {
    client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
    await client.connect();
    dbName = `jarc_migration_test_ui${crypto.randomBytes(6).toString("hex")}`;
    const wrapper = { connect: async () => {}, close: async () => {}, startSession: (...a) => client.startSession(...a), db: () => client.db(dbName) };
    await ensureRecordLinks(client.db(dbName));
    await LC.ensureRecordLinkCleanups(client.db(dbName));
    const issuer = await createTokenIssuer();
    const port = await freePort();
    base = `http://localhost:${port}`;
    const entra = { ...issuer.config, redirectUri: `${base}/`, appOrigin: base };
    const make = async (connectBoards) => {
      const connection = new MongoConnection({ uri: "mongodb://127.0.0.1:27027", dbName: "jarc_database", createClient: () => wrapper });
      await connection.connect();
      await ensureDatabase(connection.db);
      const dataLayer = createDataLayer({ connection, logger: { error() {}, warn() {}, info() {}, log() {} }, fileStore: new MemoryFileStore(), recordSearch: "off" });
      return createApp({ /* D-35-1: Mirror columns are test fixtures here */ testOnly: { mirrorConfig: true }, repository: new MemoryStateRepository(), environment: "test", dataLayer, auth: { mode: "entra", entra, verify: createEntraVerifier({ ...entra, keySet: issuer.keySet }) }, accessPolicy: "role_based", features: { connectBoards }, ...(connectBoards ? { relations: new RecordLinkStatus({ ok: true, jobs: true }) } : {}), logger: { error() {} } });
    };
    on = await make(true); off = await make(false); current = on;
    const outer = express();
    outer.use((req, res, next) => { if (req.path.startsWith("/api/v1/") && req.method !== "GET") requests.push(`${req.method} ${req.path}`); next(); });
    outer.get("/__test/id-token", async (req, res) => {
      const email = String(req.query.email || "");
      const claims = { oid: String(req.query.oid), name: String(req.query.name || ""), email, preferred_username: email, nonce: String(req.query.nonce || "") };
      if (req.query.admin === "1") claims.roles = ["JARC.Admin"];
      res.set("Cache-Control", "no-store").json({ token: await issuer.token(claims) });
    });
    outer.use((req, res, next) => current(req, res, next));
    server = await new Promise((resolve) => { const s = outer.listen(port, "127.0.0.1", () => resolve(s)); });

    await freshBrowser("mia");
    const miaId = (await api("GET", "/me")).body.user.id;
    await freshBrowser("admin", true);
    const wsA = (await api("POST", "/workspaces", { name: "Projects space" })).body.workspace, wsB = (await api("POST", "/workspaces", { name: "Clients space" })).body.workspace;
    assert.equal((await api("POST", `/workspaces/${wsA.id}/members`, { userId: miaId, role: "MEMBER" })).status, 201); // not in Clients space
    boards.Clients = (await api("POST", `/workspaces/${wsB.id}/boards`, { name: "Clients", columns: [{ key: "serial", label: "Client", type: "text", required: true }, { key: "value", label: "Value", type: "number" }] })).body.board;
    const named = [["Acme", 100], ["Globex", 50], ["Initech", 7], ["Zeta", 1], ...Array.from({ length: 24 }, (_, i) => [`Client ${String(i + 1).padStart(2, "0")}`, 1])];
    const made = (await api("POST", `/boards/${boards.Clients.id}/records/batch`, { records: named.map(([serial, value]) => ({ values: { serial, value } })) })).body.items;
    for (const r of made) ids[r.values.serial] = r.id;
    const zeta = made.find((r) => r.values.serial === "Zeta");
    const columns = (target) => [{ key: "serial", label: "Project", type: "text", required: true }, { key: "client", label: "Clients", type: "connect", link: { boardId: target.id }, multiple: true }, { key: "total", label: "Total value", type: "mirror", mirror: { via: "client", column: "value", show: "sum" } }, { key: "lead", label: "Lead client", type: "connect", link: { boardId: target.id } }];
    boards.Projects = (await api("POST", `/workspaces/${wsA.id}/boards`, { name: "Projects", columns: columns(boards.Clients) })).body.board;
    boards.Archive = (await api("POST", `/workspaces/${wsA.id}/boards`, { name: "Projects archive", columns: columns(boards.Clients) })).body.board;
    boards.Sources = (await api("POST", `/workspaces/${wsA.id}/boards`, { name: "Sources", columns: [{ key: "serial", label: "Source", type: "text", required: true }, { key: "proj", label: "Project", type: "connect", link: { boardId: boards.Projects.id }, multiple: true }] })).body.board;
    const projects = (await api("POST", `/boards/${boards.Projects.id}/records/batch`, { records: [
      { values: { serial: "Alpha", client: [ids.Acme, ids.Globex, ids.Zeta], lead: [ids.Acme] } },
      { values: { serial: "Beta", client: [ids.Acme] } },
      { values: { serial: "Gamma", client: [ids.Initech] } },
      { values: { serial: "Full", client: made.slice(0, 28).map((r) => r.id) } },
    ] })).body.items;
    for (const r of projects) ids[r.values.serial] = r.id;
    assert.equal((await api("POST", `/boards/${boards.Sources.id}/records`, { values: { serial: "S1", proj: [ids.Beta] } })).status, 201);
    // Zeta archived after it was linked (archived links stay; new ones can't be made).
    assert.equal((await api("PATCH", `/records/${zeta.id}`, { expectedVersion: zeta.version, archived: true })).status, 200);
    // A link to a record that no longer exists, as a crash before the cleanup could leave it (raw, never through the API).
    ids.dead = new ObjectId().toHexString();
    await client.db(dbName).collection("records").updateOne({ _id: new ObjectId(ids.Alpha) }, { $push: { "values.client": ids.dead } });
    // "Full": 100 links (the cell bound), raw as well: the API's own 100 cap is what the picker's notice explains.
    const filler = Array.from({ length: 72 }, () => new ObjectId().toHexString());
    await client.db(dbName).collection("records").updateOne({ _id: new ObjectId(ids.Full) }, { $set: { "values.client": [...made.slice(0, 28).map((r) => r.id), ...filler] } });
  });
  after(async () => {
    await b?.close();
    for (const app of [on, off]) app?.locals?.realtime?.closeAll?.();
    await new Promise((r) => (server ? server.close(r) : r()));
    const d = client?.db(dbName);
    for (const c of (await d?.listCollections({}, { nameOnly: true }).toArray().catch(() => [])) || []) await d.collection(c.name).drop().catch(() => {});
    await client?.close();
  });

  test("cells (light and dark): linked names; an archived link struck through; a deleted one never a chip; no IDs on screen", async () => {
    for (const theme of ["light", "dark"]) {
      await openBoard("Projects", { theme });
      assert.ok(await b.waitFor(`/Acme/.test(${row("Alpha")}?.querySelector('td[data-column-key=client]')?.textContent || '')`, 10000), `${theme}: names`);
      const chips = await b.evaluate(`[...${row("Alpha")}.querySelectorAll('td[data-column-key=client] .link-chip')].map((c) => ({ text: c.textContent.trim(), archived: c.classList.contains('link-chip--archived'), deco: getComputedStyle(c).textDecorationLine }))`);
      assert.deepEqual(chips.map((c) => c.text), ["Acme", "Globex", "Zeta"], `${theme}: the deleted record has no chip`);
      assert.deepEqual(chips.map((c) => c.archived), [false, false, true]);
      assert.match(chips[2].deco, /line-through/, `${theme}: archived struck through`);
      ok(await checkInteractable(page(), `${rowSel("Alpha")} td[data-column-key=client] .link-chip--archived`, { focus: false }), `${theme}: the archived chip is really visible`);
      assert.doesNotMatch(await b.evaluate("[...document.querySelectorAll('td[data-column-key=client], td[data-column-key=lead], td[data-column-key=total]')].map((td) => td.innerText + ' ' + (td.querySelector('[title]')?.title || '')).join(' ')"), HEX, "no linked record ID in Connect / Mirror cells");
    }
  });

  test("picker (desktop, light): locked Unavailable record without name or ID, archived not selectable, Load more, search, keyboard save; dropped link reported", async () => {
    await openBoard("Projects");
    await openCellPicker("Alpha");
    const html = await b.evaluate("document.querySelector('.connect-picker').outerHTML");
    assert.ok(!html.includes(ids.dead), "the unavailable link's ID is not in the picker");
    const locked = await checkInteractable(page(), ".connect-picker .link-chip--restricted", { focus: false });
    ok(locked, "the locked Unavailable record is visible");
    assert.equal(await b.evaluate("document.querySelector('.connect-picker .link-chip--restricted').textContent.trim()"), "Unavailable record");
    assert.equal(await b.evaluate("!!document.querySelector('.connect-picker .is-chosen.link-chip--archived')"), true, "archived chosen link marked");
    const results = () => b.evaluate("[...document.querySelectorAll('.connect-picker .relation-results [data-action=connect-toggle]')].map((i) => i.closest('label').textContent.trim())");
    assert.ok(!(await results()).includes("Zeta"), "archived records are never offered");
    assert.match(await b.evaluate("document.querySelector('.connect-picker .relation-count').textContent"), /^20 records of Clients shown · more available$/);
    const more = await verifyControl(page(), ".connect-picker [data-action=connect-more]", { click: true, expect: "!/more available/.test(document.querySelector('.connect-picker .relation-count').textContent) && !document.querySelector('.connect-picker [data-action=connect-more]')", closeWith: null });
    ok(more, "Load more");
    assert.match(await b.evaluate("document.querySelector('.connect-picker .relation-count').textContent"), /^27 records of Clients shown$/, "27 = 28 minus the archived one");
    // Search, then the keyboard: ↓ to the only result, Space ticks it, Enter saves.
    await b.evaluate("document.querySelector('.connect-picker [data-action=connect-search]').focus()");
    for (const ch of "init") await b.send("Input.insertText", { text: ch });
    assert.ok(await b.waitFor("[...document.querySelectorAll('.connect-picker .relation-results [data-action=connect-toggle]')].map((i) => i.closest('label').textContent.trim()).join('|') === 'Initech'", 8000), "search narrows to Initech");
    // ↓ walks the chosen links (4) and then the results; ↑ goes back.
    for (let i = 0; i < 5; i += 1) await b.key("ArrowDown");
    assert.equal(await b.evaluate(`document.activeElement?.dataset.link === ${JSON.stringify(ids.Initech)}`), true, "↓ reaches the result");
    await b.key("ArrowUp");
    assert.equal(await b.evaluate("document.activeElement?.dataset.slot === '3'"), true, "↑ back to the locked Unavailable record");
    await b.key("ArrowDown");
    await b.key(" ");
    assert.ok(await b.waitFor(`document.activeElement?.dataset.link === ${JSON.stringify(ids.Initech)} && !!document.activeElement.closest('.is-chosen')`, 3000), "Space ticks it; focus follows it into the chosen list");
    await b.key("Enter");
    assert.ok(await b.waitFor("!document.querySelector('.connect-picker')", 5000), "Enter saves and closes");
    assert.ok(await b.waitFor(`(async () => { const r = await (await fetch("/api/v1/records/${ids.Alpha}")).json(); return JSON.stringify(r.record.values.client) === JSON.stringify(${JSON.stringify([ids.Acme, ids.Globex, ids.Zeta, ids.Initech])}); })()`, 8000), "saved: the dead ID dropped by the server, Initech added");
    assert.ok(await waitToast("/1 link to deleted records was removed/"), `droppedLinks notice: ${await toasts()}`);
  });

  test("picker: one-value column replaces; the 100-link notice disables new picks; Esc closes without saving", async () => {
    await openBoard("Projects");
    await openCellPicker("Alpha", "lead");
    await b.evaluate(`(() => { const box = document.querySelector('.connect-picker .relation-results [data-link="${ids["Client 01"]}"]'); box.focus(); })()`);
    await b.key(" ");
    assert.equal(await b.evaluate("document.querySelectorAll('.connect-picker .is-chosen').length"), 1, "one value: the new pick replaces the old");
    await b.key("Escape");
    assert.ok(await b.waitFor("!document.querySelector('.connect-picker')", 3000), "Esc closes");
    assert.deepEqual((await record(ids.Alpha)).values.lead, [ids.Acme], "nothing saved");
    await openCellPicker("Full");
    ok(await checkInteractable(page(), ".connect-picker .relation-limit", { focus: false }), "the 100-link notice");
    assert.match(await b.evaluate("document.querySelector('.connect-picker .relation-limit').textContent"), /at most 100 links/);
    assert.equal(await b.evaluate("[...document.querySelectorAll('.connect-picker .relation-results [data-action=connect-toggle]')].every((i) => i.disabled)"), true, "new picks disabled");
    await b.key("Escape");
  });

  test("picker on a 390 px phone (dark): search, results, Load more and Save are really usable (tap)", async () => {
    await openBoard("Projects", { viewport: PHONE, theme: "dark" });
    await openCellPicker("Beta", "client", PHONE);
    for (const sel of [".connect-picker [data-action=connect-search]", ".connect-picker .relation-results [data-action=connect-toggle]", ".connect-picker [data-action=connect-more]", ".connect-picker [data-action=connect-save]"]) ok(await checkInteractable(page(), sel), `phone: ${sel}`);
    assert.equal(await b.evaluate("document.documentElement.scrollWidth <= innerWidth + 1"), true, "no sideways scroll");
    await b.key("Escape");
  });

  test("record drawer, Linked from (the real C3.1-5 route): no panel when nothing links here; grouped names that open; hidden boards left out", async () => {
    await openBoard("Projects");
    // Alpha: nothing links to it. The real route answers { items: [] } and the drawer shows no panel and no error.
    assert.deepEqual((await api("GET", `/records/${ids.Alpha}/backlinks`)).body, { items: [] }, "the real route: nothing links to Alpha");
    await b.evaluate(`${row("Alpha")}.querySelector('[data-action=edit]').click()`);
    assert.ok(await b.waitFor("!!document.querySelector('.record-drawer')", 8000), "drawer");
    await sleep(800);
    assert.equal(await b.evaluate("!!document.querySelector('.record-drawer .drawer-backlinks')"), false, "no panel when nothing links here");
    await b.key("Escape");
    // Beta: S1 on Sources links it (made in before()). No stub: the server's own answer drives the panel.
    const real = (await api("GET", `/records/${ids.Beta}/backlinks`)).body;
    assert.deepEqual(real.items.map((i) => [i.boardId, i.boardName, i.columnKey, i.columnLabel, i.name, i.archived]), [[boards.Sources.id, "Sources", "proj", "Project", "S1", false]], `the real route: ${JSON.stringify(real)}`);
    const seen = [];
    await b.evaluate(`(() => { const real = window.fetch; window.__seen = []; window.fetch = (u, o) => { if (/\\/backlinks$/.test(String(u))) window.__seen.push(String(u)); return real(u, o); }; })()`);
    await b.evaluate(`${row("Beta")}.querySelector('[data-action=edit]').click()`);
    assert.ok(await b.waitFor("!!document.querySelector('.record-drawer .drawer-backlinks [data-action=open-linked-record]')", 8000), "Linked from panel");
    seen.push(...await b.evaluate("window.__seen"));
    assert.ok(seen.some((u) => u.endsWith(`/api/v1/records/${ids.Beta}/backlinks`)), `the page asked the real route: ${seen.join(", ")}`);
    ok(await checkInteractable(page(), ".record-drawer .drawer-backlinks [data-action=open-linked-record]"), "the backlink is usable");
    assert.match(await b.evaluate("document.querySelector('.drawer-backlinks').textContent.replace(/\\s+/g, ' ')"), /Linked from\s*Sources\s*S1/);
    assert.equal(await b.evaluate("document.querySelector('.drawer-backlinks [data-action=open-linked-record]').dataset.link"), real.items[0].recordId, "the chip opens the source record (S1), not Beta");
    assert.doesNotMatch(await b.evaluate("document.querySelector('.drawer-backlinks').innerText"), HEX, "no IDs shown");
    await b.key("Escape");
    // Mia can open Projects and Sources (Projects space) — she sees S1 too; nothing from a board she can't open is ever listed.
    await freshBrowser("mia");
    const mia = (await api("GET", `/records/${ids.Beta}/backlinks`)).body;
    assert.deepEqual(mia.items.map((i) => i.name), ["S1"], `Mia: ${JSON.stringify(mia)}`);
    await freshBrowser("admin", true);
  });

  test("record drawer, Linked from: a capped answer (partial: \"limit\") says the list is incomplete, also with no items; a complete one doesn't", async () => {
    // The real route's answer is rewritten in the page only to add or keep the `partial` marker (a 200-row cap needs > 200
    // inbound links); the panel itself, the adapter and the controller are the real ones. Release acceptance (review 2026-12-04).
    const NOTICE = "Showing the first 200.";
    const drawerOf = async (name, patch) => {
      await openBoard("Projects");
      await b.evaluate(`(() => { const real = window.fetch; window.fetch = async (u, o) => { const res = await real(u, o); if (!/\\/backlinks$/.test(String(u))) return res; const body = await res.json(); const next = (${patch})(body); return new Response(JSON.stringify(next), { status: res.status, headers: { "Content-Type": "application/json" } }); }; })()`);
      await b.evaluate(`${row(name)}.querySelector('[data-action=edit]').click()`);
      assert.ok(await b.waitFor("!!document.querySelector('.record-drawer')", 8000), `${name}: drawer`);
    };
    const panelText = () => b.evaluate("(document.querySelector('.record-drawer .drawer-backlinks')?.textContent || '').replace(/\\s+/g, ' ')");

    // Items and partial: the chips and the notice.
    await drawerOf("Beta", `(body) => ({ ...body, partial: "limit" })`);
    assert.ok(await b.waitFor("!!document.querySelector('.record-drawer .drawer-backlinks [data-action=open-linked-record]')", 8000), "Linked from panel");
    assert.ok((await panelText()).includes(NOTICE), `notice with items: ${await panelText()}`);
    assert.doesNotMatch(await b.evaluate("document.querySelector('.drawer-backlinks').innerText"), HEX, "no IDs shown");
    await b.key("Escape");

    // No items (none visible to this reader) but partial: the panel still appears, with the notice and no count or name.
    await drawerOf("Alpha", `(body) => ({ items: [], partial: "limit" })`);
    assert.ok(await b.waitFor("!!document.querySelector('.record-drawer .drawer-backlinks')", 8000), "panel shown for a partial empty answer");
    const empty = await panelText();
    assert.ok(empty.includes(NOTICE), `notice with no items: ${empty}`);
    assert.doesNotMatch(empty, /\d+ (link|record|board)s?/i, "no count beyond the fixed cap text");
    assert.doesNotMatch(await b.evaluate("document.querySelector('.drawer-backlinks').innerText"), HEX, "no IDs shown");
    await b.key("Escape");

    // Complete answer (no partial): the panel without the notice.
    await drawerOf("Beta", `(body) => { const { partial, ...rest } = body; return rest; }`);
    assert.ok(await b.waitFor("!!document.querySelector('.record-drawer .drawer-backlinks [data-action=open-linked-record]')", 8000), "Linked from panel");
    assert.ok(!(await panelText()).includes(NOTICE), `no notice when complete: ${await panelText()}`);
    await b.key("Escape");
  });

  test("record drawer: linked records are buttons that open the linked-record drawer (read-only, names only); Back returns", async () => {
    await openBoard("Projects");
    await b.evaluate(`${row("Beta")}.querySelector('[data-action=edit]').click()`);
    assert.ok(await b.waitFor("!!document.querySelector('.record-drawer .drawer-relation[data-column-key=client] [data-action=open-linked-record]')", 8000), "drawer chip");
    const r = await verifyControl(page(), ".record-drawer .drawer-relation[data-column-key=client] [data-action=open-linked-record]", { click: true, expect: "/Acme/.test(document.querySelector('.linked-record-drawer h2')?.textContent || '')", closeWith: null });
    ok(r, "the linked record opens");
    assert.match(await b.evaluate("document.querySelector('.linked-record-drawer').textContent"), /Value\s*100/);
    assert.equal(await b.evaluate("document.querySelectorAll('.linked-record-drawer input, .linked-record-drawer textarea').length"), 0, "read-only");
    ok(await verifyControl(page(), ".linked-record-drawer [data-action=linked-record-back]", { click: true, expect: "!!document.querySelector('.record-drawer')", closeWith: "Escape", closed: "!document.querySelector('.record-drawer')" }), "Back returns; Esc closes");
  });

  test("delete: the confirm warns about links from other boards (no names, no count); afterwards '1 link removed'", async () => {
    await openBoard("Projects");
    await b.evaluate(`(() => { const btn = document.createElement('button'); btn.dataset.action = 'delete'; btn.dataset.id = ${row("Beta")}.dataset.recordContext; btn.hidden = true; document.querySelector('.board-view-region').append(btn); btn.click(); btn.remove(); })()`);
    assert.ok(await b.waitFor("!!document.querySelector('.confirm-modal')", 5000), "confirm");
    const text = await b.evaluate("document.querySelector('.confirm-modal p').textContent");
    assert.match(text, /Links from other boards to this record are removed; Undo can't restore them\./);
    assert.doesNotMatch(text, /Sources|\d/, "no board names, no counts");
    ok(await verifyControl(page(), ".confirm-modal [data-action=confirm-delete-records]", { click: true, expect: "!document.querySelector('.confirm-modal')", closeWith: null }), "confirm button");
    assert.ok(await waitToast("/1 link removed from other records/"), `toast: ${await toasts()}`);
    const s1 = await client.db(dbName).collection("records").findOne({ boardId: new ObjectId(boards.Sources.id) });
    assert.deepEqual(s1.values.proj, [], "the inbound link was removed by the server");
  });

  test("move (Connect on): the browser uses the server move route; links travel; a refusal (403) is explained and nothing moves", async () => {
    // S2 on Sources links Gamma: the move gives Gamma a new ID, so that link is removed (and counted: Sources is viewable).
    assert.equal((await api("POST", `/boards/${boards.Sources.id}/records`, { values: { serial: "S2", proj: [ids.Gamma] } })).status, 201);
    await openBoard("Projects");
    const before = requests.length;
    await b.evaluate(`(() => { const btn = document.createElement('button'); btn.dataset.action = 'confirm-move-record'; btn.dataset.id = ${row("Gamma")}.dataset.recordContext; btn.dataset.board = ${JSON.stringify(boards.Archive.id)}; btn.hidden = true; document.querySelector('.board-view-region').append(btn); btn.click(); btn.remove(); })()`);
    assert.ok(await b.waitFor(`(async () => (await (await fetch("/api/v1/boards/${boards.Archive.id}/records")).json()).items.some((r) => r.values.serial === "Gamma"))()`, 10000), "Gamma is on the archive board");
    const sent = requests.slice(before);
    assert.ok(sent.includes(`POST /api/v1/boards/${boards.Projects.id}/records/move`), `the move route: ${sent.join(", ")}`);
    assert.ok(!sent.some((r) => /\/records(\/batch)?$/.test(r) && r.startsWith("POST")), "no browser-side copy");
    const moved = (await api("GET", `/boards/${boards.Archive.id}/records`)).body.items.find((r) => r.values.serial === "Gamma");
    assert.deepEqual(moved.values.client, [ids.Initech], "the link travelled");
    assert.equal(await record(ids.Gamma), null, "the original is gone (new ID on the destination)");
    assert.ok(await waitToast("/1 link removed from other records/"), `move toast: ${await toasts()}`);
    assert.doesNotMatch(await toasts(), /Sources|[0-9a-f]{24}/, "a count only: no board names, no IDs");
    // Mia can't open Clients: her move of Alpha (whose restricted column holds links) is refused by the server with 403.
    await freshBrowser("mia");
    await openBoard("Projects");
    assert.ok(await b.waitFor(`!!${row("Alpha")}?.querySelector('td[data-column-key=client] .relation-locked')`, 10000), "lock for Mia");
    miaLockBefore = await b.evaluate(`${row("Alpha")}.querySelector('td[data-column-key=client] .relation-locked').outerHTML`);
    assert.match(miaLockBefore, /aria-label="Linked board unavailable"/, "owner decision 2026-12-01: the generic text while Connect is on");
    await b.evaluate(`(() => { const btn = document.createElement('button'); btn.dataset.action = 'confirm-move-record'; btn.dataset.id = ${row("Alpha")}.dataset.recordContext; btn.dataset.board = ${JSON.stringify(boards.Archive.id)}; btn.hidden = true; document.querySelector('.board-view-region').append(btn); btn.click(); btn.remove(); })()`);
    assert.ok(await waitToast("/The records weren't moved: they hold links you can't open/", 10000), `refusal toast: ${await toasts()}`);
    assert.ok(await b.waitFor(`!!${row("Alpha")}`, 5000), "Alpha is back on Projects");
    assert.ok(await record(ids.Alpha), "nothing moved on the server");
    assert.doesNotMatch(await toasts(), HEX, "no IDs in the toasts");
    await freshBrowser("admin", true);
  });

  test("SWITCH OFF (same data): no Connect offered — no picker, no Connect in Add column, no link warning, the browser's own move", async (t) => {
    current = off;
    t.after(() => { current = on; });
    await freshBrowser("admin", true);
    // Two boards without Connect columns (as every board in production today): the browser's move, unchanged.
    const ws = (await api("GET", `/boards/${boards.Projects.id}`)).body.board.workspaceId;
    boards.PlainA = (await api("POST", `/workspaces/${ws}/boards`, { name: "Plain A", columns: [{ key: "serial", label: "Item", type: "text", required: true }] })).body.board;
    boards.PlainB = (await api("POST", `/workspaces/${ws}/boards`, { name: "Plain B", columns: [{ key: "serial", label: "Item", type: "text", required: true }] })).body.board;
    assert.ok((await api("POST", `/boards/${boards.PlainA.id}/records`, { values: { serial: "Delta" } })).body.record, "record created with the switch off");
    await freshBrowser("admin", true);
    await openBoard("Projects");
    assert.equal(await b.evaluate("(async () => (await (await fetch('/api/v1/features')).json()).features.connectBoards)()"), false, "/features says off");
    const sel = `${rowSel("Alpha")} td[data-column-key=client] .cell-display`;
    const r = await checkInteractable(page(), sel, { focus: false });
    await realClick(page(), r.center.x, r.center.y);
    assert.ok(await waitToast("/Connect columns are switched off/"), `toast: ${await toasts()}`);
    assert.equal(await b.evaluate("!!document.querySelector('.connect-picker')"), false, "no picker");
    assert.equal(await b.evaluate("document.querySelectorAll('.relation-broken').length"), 0, "no broken state with the switch off (as before)");
    // Add column: the picker opens, Connect / Mirror are not offered.
    await clickAction("add-column");
    assert.ok(await b.waitFor("document.querySelectorAll('.column-picker [data-type]').length > 3", 5000), "Add column picker");
    assert.deepEqual(await b.evaluate("[...document.querySelectorAll('.column-picker [data-type]')].map((o) => o.dataset.type).filter((t) => t === 'connect' || t === 'mirror')"), [], "Add column: no Connect or Mirror");
    await b.key("Escape");
    // Delete confirm (a board other boards link to): no link warning with the switch off.
    await b.evaluate(`(() => { const btn = document.createElement('button'); btn.dataset.action = 'delete'; btn.dataset.id = ${row("Alpha")}.dataset.recordContext; btn.hidden = true; document.querySelector('.board-view-region').append(btn); btn.click(); btn.remove(); })()`);
    assert.ok(await b.waitFor("!!document.querySelector('.confirm-modal')", 5000), "confirm");
    assert.doesNotMatch(await b.evaluate("document.querySelector('.confirm-modal p').textContent"), /Links from other boards/, "no link warning");
    await b.key("Escape");
    // Move: the browser's create + delete; the server move route isn't used (it doesn't exist with the switch off).
    await b.open(`${base}/boards/${boards.PlainA.id}`, DESKTOP);
    assert.ok(await b.waitFor("document.querySelectorAll('tr[data-record-context]').length > 0", 20000), "Plain A rows");
    const before = requests.length;
    await b.evaluate(`(() => { const btn = document.createElement('button'); btn.dataset.action = 'confirm-move-record'; btn.dataset.id = [...document.querySelectorAll('tr[data-record-context]')].find((t) => t.textContent.includes("Delta")).dataset.recordContext; btn.dataset.board = ${JSON.stringify(boards.PlainB.id)}; btn.hidden = true; document.querySelector('.board-view-region').append(btn); btn.click(); btn.remove(); })()`);
    assert.ok(await b.waitFor(`(async () => (await (await fetch("/api/v1/boards/${boards.PlainB.id}/records")).json()).items.some((r) => r.values.serial === "Delta"))()`, 10000), "Delta moved");
    const sent = requests.slice(before);
    assert.ok(!sent.some((x) => x.endsWith("/records/move")), `no move route: ${sent.join(", ")}`);
    assert.ok(sent.includes(`POST /api/v1/boards/${boards.PlainB.id}/records`), `the browser's own copy: ${sent.join(", ")}`);
    assert.equal((await api("POST", `/boards/${boards.Projects.id}/records/move`, { targetBoardId: boards.Archive.id, records: [] })).status, 404, "the route doesn't exist");
  });

  test("SWITCH OFF on a board holding a Connect column: create and move send no [] for it and succeed; records with links are refused before anything is sent", async (t) => {
    current = off;
    t.after(() => { current = on; });
    await freshBrowser("admin", true);
    // Every write body the page sends to /records* is kept (read only) to prove no Connect key goes out.
    await b.send("Page.addScriptToEvaluateOnNewDocument", { source: `(() => { const real = window.fetch; window.__bodies = []; window.fetch = (u, o) => { if (o && o.method && o.method !== "GET" && /\\/records/.test(String(u))) window.__bodies.push({ url: String(u).replace(location.origin, ""), method: o.method, body: typeof o.body === "string" ? o.body : null }); return real(u, o); }; })()` });
    await openBoard("Projects");
    assert.equal(await b.evaluate("(async () => (await (await fetch('/api/v1/features')).json()).features.connectBoards)()"), false, "/features says off");
    const bodies = () => b.evaluate("window.__bodies || []");
    // Create (quick create: name, Enter) on Projects, which has the Connect columns client + lead (and the Mirror total).
    assert.ok(await b.evaluate(`(() => { const btn = document.querySelector('.board-tools [data-action="open-form"], [data-action="open-form"]'); if (!btn) return false; btn.click(); return true; })()`), "New record button");
    assert.ok(await b.waitFor("!!document.querySelector('form.quick-create-modal [name=serial]')", 5000), "quick create opens");
    await b.evaluate("document.querySelector('form.quick-create-modal [name=serial]').focus()");
    await b.send("Input.insertText", { text: "Omega" });
    await b.key("Enter");
    const omegaOn = (boardId) => `(async () => (await (await fetch("/api/v1/boards/${boardId}/records?limit=200")).json()).items.find((r) => r.values.serial === "Omega") || null)()`;
    assert.ok(await b.waitFor(`${omegaOn(boards.Projects.id)}.then((r) => !!r)`, 10000), `Omega created with the switch off: ${await toasts()} ${JSON.stringify(await bodies())}`);
    let sent = await bodies();
    const createBodies = sent.filter((s) => s.method === "POST" && s.url.startsWith(`/api/v1/boards/${boards.Projects.id}/records`));
    assert.ok(createBodies.length >= 1, `the create was sent: ${JSON.stringify(sent)}`);
    for (const s of sent) assert.doesNotMatch(s.body || "", /"(client|lead|total)"/, `no Connect / Mirror key sent: ${s.method} ${s.url} ${s.body}`);
    assert.doesNotMatch(await toasts(), /switched off|couldn't|could not|refused/i, "no refusal");
    const omega = await b.evaluate(omegaOn(boards.Projects.id));
    // The server reads a Connect cell it never received as empty, as it always has.
    assert.deepEqual([omega.values.client ?? [], omega.values.lead ?? []], [[], []], `no links: ${JSON.stringify(omega.values)}`);
    // Move Omega (empty Connect cells) to "Projects archive" (the same columns): the browser's copy + delete, no [] sent.
    await b.evaluate("window.__bodies.length = 0");
    await b.evaluate(`(() => { const btn = document.createElement('button'); btn.dataset.action = 'confirm-move-record'; btn.dataset.id = ${row("Omega")}.dataset.recordContext; btn.dataset.board = ${JSON.stringify(boards.Archive.id)}; btn.hidden = true; document.querySelector('.board-view-region').append(btn); btn.click(); btn.remove(); })()`);
    assert.ok(await b.waitFor(`${omegaOn(boards.Archive.id)}.then((r) => !!r)`, 10000), `Omega moved with the switch off: ${await toasts()} ${JSON.stringify(await bodies())}`);
    assert.ok(await b.waitFor(`${omegaOn(boards.Projects.id)}.then((r) => !r)`, 10000), "and gone from Projects");
    sent = await bodies();
    assert.ok(!sent.some((s) => s.url.endsWith("/records/move")), "no server move route (switch off)");
    assert.ok(sent.some((s) => s.method === "POST" && s.url.startsWith(`/api/v1/boards/${boards.Archive.id}/records`)), `the browser's copy: ${JSON.stringify(sent)}`);
    for (const s of sent) assert.doesNotMatch(s.body || "", /"(client|lead|total)"/, `no Connect / Mirror key sent on the move: ${s.method} ${s.url} ${s.body}`);
    assert.match(await toasts(), /Record moved/);
    // Alpha holds links: refused in the browser with the reason; nothing is sent, nothing moves.
    await b.evaluate("window.__bodies.length = 0");
    await b.evaluate(`(() => { const btn = document.createElement('button'); btn.dataset.action = 'confirm-move-record'; btn.dataset.id = ${row("Alpha")}.dataset.recordContext; btn.dataset.board = ${JSON.stringify(boards.Archive.id)}; btn.hidden = true; document.querySelector('.board-view-region').append(btn); btn.click(); btn.remove(); })()`);
    assert.ok(await waitToast("/Record not moved: Connect columns are switched off: records with links/"), `refusal: ${await toasts()}`);
    await sleep(500);
    assert.deepEqual(await bodies(), [], "nothing sent");
    assert.ok(await record(ids.Alpha), "Alpha still on Projects");
    // A single move to a board without the Connect columns (it would have to add them): refused before anything is sent.
    await b.open(`${base}/boards/${boards.Archive.id}`, DESKTOP);
    assert.ok(await b.waitFor(`!!${row("Omega")}`, 20000), "Omega on the archive board");
    await b.evaluate("window.__bodies.length = 0");
    await b.evaluate(`(() => { const btn = document.createElement('button'); btn.dataset.action = 'confirm-move-record'; btn.dataset.id = ${row("Omega")}.dataset.recordContext; btn.dataset.board = ${JSON.stringify(boards.PlainB.id)}; btn.hidden = true; document.querySelector('.board-view-region').append(btn); btn.click(); btn.remove(); })()`);
    assert.ok(await waitToast("/Record not moved: Connect columns are switched off: \"Clients\" can't be added/"), `refusal: ${await toasts()}`);
    await sleep(500);
    assert.deepEqual(await bodies(), [], "nothing sent");
    assert.ok(await b.evaluate(`${omegaOn(boards.Archive.id)}.then((r) => !!r)`), "Omega stays");
  });
  test("archived linked board: existing links still show; the picker says so and offers no new picks", async () => {
    const clients = (await api("GET", `/boards/${boards.Clients.id}`)).body.board;
    assert.equal((await api("PATCH", `/boards/${clients.id}`, { expectedVersion: clients.version, archived: true })).status, 200);
    try {
      // The real C3.0-b marker from /related (no stub): both Connect columns of Projects link the archived board.
      const rel = (await api("GET", `/boards/${boards.Projects.id}/related?ids=${ids.Alpha}`)).body;
      assert.deepEqual([...(rel.archived || [])].sort(), ["client", "lead"], `/related archived marker: ${JSON.stringify(rel.archived)}`);
      // A new link to it is refused by the server (after authorization), with the fixed reason.
      const cur = (await api("GET", `/records/${ids.Alpha}`)).body.record;
      const refused = await api("PATCH", `/records/${ids.Alpha}`, { expectedVersion: cur.version, values: { lead: [ids["Client 02"]] } });
      assert.equal(refused.status, 400, JSON.stringify(refused.body));
      assert.equal(refused.body.error?.details?.reason ?? refused.body.error?.reason ?? refused.body.details?.reason, "connect-archived", JSON.stringify(refused.body));
      // The page's own /related answers are recorded (read only, not changed) to prove the marker reaches the browser.
      await b.send("Page.addScriptToEvaluateOnNewDocument", { source: `(() => { const real = window.fetch; window.__related = []; window.fetch = async (u, o) => { const r = await real(u, o); if (/\\/related\\?/.test(String(u))) r.clone().json().then((j) => window.__related.push(j.archived || null)).catch(() => {}); return r; }; window.__events = []; window.addEventListener("jarc-related", () => window.__events.push([Math.round(performance.now()), document.querySelectorAll("tr[data-record-context]").length])); })()` });
      await openBoard("Projects");
      const linksRead = await b.waitFor(`/Acme/.test(${row("Alpha")}?.querySelector('td[data-column-key=client]')?.textContent || '')`, 10000);
      assert.ok(linksRead, linksRead ? "" : `links still read — ${await diag()}`);
      assert.ok(await b.waitFor("(window.__related || []).some((a) => Array.isArray(a) && a.includes('client'))", 8000), `the page received the server's archived marker: ${JSON.stringify(await b.evaluate("window.__related"))}`);
      await openCellPicker("Alpha");
      ok(await checkInteractable(page(), ".connect-picker .relation-archived", { focus: false }), "the archived notice");
      assert.equal(await b.evaluate("[...document.querySelectorAll('.connect-picker .relation-results [data-action=connect-toggle]')].every((i) => i.disabled)"), true, "no new picks");
      await b.key("Escape");
    } finally {
      const now = (await api("GET", `/boards/${boards.Clients.id}`)).body.board;
      await api("PATCH", `/boards/${now.id}`, { expectedVersion: now.version, archived: false });
    }
  });

  test("broken: after the linked board is deleted, Connect cells are empty with no chips, Mirrors show a dash, settings explain why", async () => {
    const clients = (await api("GET", `/boards/${boards.Clients.id}`)).body.board;
    const del = await api("DELETE", `/boards/${clients.id}?expectedVersion=${clients.version}`);
    assert.equal(del.status, 200, JSON.stringify(del.body).slice(0, 200));
    await openBoard("Projects");
    assert.ok(await b.waitFor(`!!${row("Alpha")}?.querySelector('td[data-column-key=client] .relation-broken')`, 10000), "broken state");
    assert.equal(await b.evaluate("document.querySelectorAll('td[data-column-key=client] .link-chip').length"), 0, "no chips");
    ok(await checkInteractable(page(), `${rowSel("Alpha")} td[data-column-key=client] .relation-broken`, { focus: false }), "the broken mark is visible");
    assert.equal(await b.evaluate(`${row("Alpha")}.querySelector('td[data-column-key=client] .relation-broken').getAttribute('aria-label')`), "Linked board was deleted");
    const mirrorBroken = await b.waitFor(`!!${row("Alpha")}?.querySelector('td[data-column-key=total] .relation-broken')`, 10000);
    assert.ok(mirrorBroken, mirrorBroken ? "" : `its Mirror: connect-broken — ${await diag()} — /related now: ${JSON.stringify((await api("GET", `/boards/${boards.Projects.id}/related?ids=${ids.Alpha}`)).body)}; cell: ${await b.evaluate(`${row("Alpha")}?.querySelector('td[data-column-key=total]')?.outerHTML`)}; stored: ${JSON.stringify((await record(ids.Alpha))?.values)}`);
    await realClick(page(), ...Object.values((await checkInteractable(page(), `${rowSel("Alpha")} td[data-column-key=client] .cell-display`, { focus: false })).center));
    assert.ok(await waitToast("/linked board was deleted/i"), `toast: ${await toasts()}`);
    assert.equal(await b.evaluate("!!document.querySelector('.connect-picker')"), false, "no picker on a broken column");
    // The column's settings say why (no IDs, no names).
    await clickAction("column-settings", { key: "client" });
    assert.ok(await b.waitFor("!!document.querySelector('.column-settings-panel .column-link-info.is-broken')", 5000), "settings: linked board section");
    ok(await checkInteractable(page(), ".column-settings-panel .column-link-info.is-broken", { focus: false }), "the explanation is visible");
    assert.match(await b.evaluate("document.querySelector('.column-link-info').textContent"), /The linked board was deleted/);
    await b.key("Escape");
    // Owner decision 2026-12-01: Mia (no role in the deleted board's workspace) sees EXACTLY what she saw while the board existed
    // and she couldn't open it — the generic lock, no broken state, no "deleted" anywhere; /related lists it as restricted.
    await freshBrowser("mia");
    await openBoard("Projects");
    assert.ok(await b.waitFor(`!!${row("Alpha")}?.querySelector('td[data-column-key=client] .relation-locked')`, 10000), "Mia: the generic lock");
    assert.equal(await b.evaluate(`${row("Alpha")}.querySelector('td[data-column-key=client] .relation-locked').outerHTML`), miaLockBefore, "same cell as for an inaccessible board");
    assert.equal(await b.evaluate("document.querySelectorAll('.relation-broken').length"), 0, "no broken state for Mia");
    const rel = (await api("GET", `/boards/${boards.Projects.id}/related?ids=${ids.Alpha}`)).body;
    assert.equal(rel.broken, undefined);
    assert.ok(rel.restricted.includes("client"));
    assert.doesNotMatch(JSON.stringify(rel), /broken|deleted/);
    const page1 = (await api("GET", `/boards/${boards.Projects.id}/records`)).body;
    assert.equal(page1.brokenColumns, undefined);
    assert.ok(page1.restrictedColumns === undefined || page1.restrictedColumns.includes("client"));
    await clickAction("column-settings", { key: "client" });
    assert.ok(await b.waitFor("!!document.querySelector('.column-settings-panel .column-link-info')", 5000), "Mia: settings: linked board section");
    assert.match(await b.evaluate("document.querySelector('.column-link-info').textContent"), /Linked board unavailable/);
    assert.doesNotMatch(await b.evaluate("document.querySelector('.column-link-info').textContent"), /deleted/);
    await b.key("Escape");
  });

});
