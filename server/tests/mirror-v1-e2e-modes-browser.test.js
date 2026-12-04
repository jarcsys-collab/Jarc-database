// Mirror D-35-2 END-TO-END evidence (no injected /related answers): the real app (Entra sign-in with a local test key, role_based,
// fake MongoDB) started IN THIS PROCESS with JARC_MIRROR_COLUMNS read through the real config parser (loadConfig) and the code gate
// as in production (testOnly: null, MIRROR_CONFIG_ENABLED false), driven by a headless browser.
//   1. off and workspaces:<A,B>: fixed Mirror state texts, in-scope values, restricted first for a reader without the linked board.
//   2. an open tab after (a) the linked board's access is removed, (b) the host board is moved out of scope: what the tab shows
//      3 s later, 33 s later without interaction (the client keeps /related answers for RELATED_TTL = 30 s), and after an in-app
//      redraw; (c) the server restarted workspaces → off → workspaces with the tabs left alone: the live reconnect re-asks
//      /related (AppController.refreshRelatedAfterReconnect). Observations are printed (t.diagnostic); only observed behaviour
//      is asserted.
//   3. CSV export by a reader without the linked board: Mirror cells never carry values.
// Fixtures (Mirror columns) are created once by a fixture server (unset, testOnly mirrorConfig, as support/entra-server.js does);
// every server under test is then started on the SAME port and the SAME fake database (sessions survive a restart).
// Synthetic people and data only. Skipped when no Chrome or Edge is installed.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { findBrowser, launch, sleep, freePort } = require("./support/headless-browser");
const { FakeMongoClient } = require("./support/fake-mongo");
const { createTokenIssuer } = require("./support/entra-tokens");
const { MongoConnection } = require("../src/db/connection");
const { ensureDatabase } = require("../src/db/bootstrap");
const { createDataLayer } = require("../src/data-layer");
const { MemoryFileStore } = require("../src/files/file-store");
const { MemoryStateRepository } = require("../src/repositories/memory-state-repository");
const { createApp } = require("../src/app");
const { createEntraVerifier } = require("../src/auth/entra-token");
const { loadConfig } = require("../src/config");
const { MIRROR_CONFIG_ENABLED } = require("../src/services/related-service");

const BROWSER = findBrowser();
const J = JSON.stringify;
const OIDS = { admin: "0d0d0d0d-0000-4000-8000-0000000000e1", eve: "0d0d0d0d-0000-4000-8000-0000000000e2", mia: "0d0d0d0d-0000-4000-8000-0000000000e3" };
const OFF_TEXT = "Mirror columns are switched off", SCOPE_TEXT = "Mirror columns aren't available for this board yet";

describe("Mirror D-35-2 end to end: real server per JARC_MIRROR_COLUMNS value, headless browser", { skip: BROWSER ? false : "no Chrome or Edge installed" }, () => {
  let port, base, issuer, entra, verify, fake, outer = null, current = null;
  const log = []; // every /related request: { at, who }
  const whoByCookie = new Map();
  const browsers = {};
  let ws, boards, rec;

  // ---- the server: (re)started on the same port and database, as a deploy with another variable value would be.
  async function boot(mirrorEnv, { fixture = false } = {}) {
    await stop();
    const connection = new MongoConnection({ uri: "mongodb://fake.invalid", dbName: "jarc_database", createClient: () => fake });
    await connection.connect();
    await ensureDatabase(connection.db);
    const dataLayer = createDataLayer({ connection, logger: { error() {} }, fileStore: new MemoryFileStore(), environment: "test" });
    // As server.js: config.mirrorColumns from loadConfig(env). The fixture server is support/entra-server.js's set-up (no scope).
    const mirrorColumns = loadConfig(mirrorEnv === undefined ? {} : { JARC_MIRROR_COLUMNS: mirrorEnv }).mirrorColumns;
    const app = createApp({ ...(fixture ? { testOnly: { mirrorConfig: true } } : { testOnly: null, mirrorColumns }), repository: new MemoryStateRepository(), environment: "test", dataLayer, auth: { mode: "entra", entra, verify }, accessPolicy: "role_based", logger: { error() {} } });
    const o = express();
    o.get("/__test/id-token", async (req, res) => {
      const email = String(req.query.email || "");
      const claims = { oid: String(req.query.oid), name: String(req.query.name || ""), email, preferred_username: email, nonce: String(req.query.nonce || "") };
      if (req.query.admin === "1") claims.roles = ["JARC.Admin"];
      res.set("Cache-Control", "no-store").json({ token: await issuer.token(claims) });
    });
    o.get("/__test/whoami", (req, res) => { whoByCookie.set(req.get("cookie") || "", String(req.query.who)); res.json({ ok: true }); });
    o.use("/api/v1", (req, res, next) => { if (/\/related$/.test(req.path)) log.push({ at: Date.now(), who: whoByCookie.get(req.get("cookie") || "") || "?" }); next(); });
    o.use((req, res, next) => app(req, res, next));
    const server = await new Promise((resolve) => { const s = o.listen(port, "127.0.0.1", () => resolve(s)); });
    current = { app, server, mode: mirrorEnv ?? "unset" };
  }
  async function stop() {
    if (!current) return;
    const { app, server } = current; current = null;
    app.locals.realtime?.closeAll();
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.(); });
  }

  // ---- browser helpers
  const signIn = (b, who, isAdmin = false) => b.evaluate(`(async () => {
    const start = await (await fetch("/api/v1/auth/sign-in/start", { method: "POST" })).json();
    const { token } = await (await fetch("/__test/id-token?oid=${OIDS[who]}&name=${who}&email=${who}@example.invalid&admin=${isAdmin ? 1 : 0}&nonce=" + start.nonce)).json();
    await fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) });
    await fetch("/__test/whoami?who=${who}");
  })()`);
  const api = (b, method, p, body) => b.evaluate(`(async () => { const { csrfToken } = await (await fetch("/api/v1/auth/session")).json(); const r = await fetch("/api/v1${p}", { method: "${method}", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken } ${body ? `, body: ${J(J(body))}` : ""} }); const t = await r.text(); return { status: r.status, body: t ? JSON.parse(t) : null }; })()`);
  const openBoard = async (b, name) => {
    await b.send("Page.navigate", { url: `${base}/` });
    assert.ok(await b.waitFor("!!document.querySelector('#sidebar .tree-item')", 15000), "app shown");
    await b.evaluate(`[...document.querySelectorAll('#sidebar .tree-item')].find((el) => el.textContent.includes(${J(name)}))?.click()`);
    assert.ok(await b.waitFor("document.querySelectorAll('tr[data-record-context]').length > 0", 15000), "rows");
    await b.evaluate("window.__sameDocument = true");
  };
  const openByLink = async (b, board) => {
    await b.send("Page.navigate", { url: `${base}/boards/${board.publicId ?? board.id}` });
    assert.ok(await b.waitFor("document.querySelectorAll('tr[data-record-context]').length > 0", 15000), "rows");
    await b.evaluate("window.__sameDocument = true");
  };
  // An in-app redraw (no page load): the same board chosen again in the sidebar.
  const redraw = async (b, name) => {
    await b.evaluate(`[...document.querySelectorAll('#sidebar .tree-item')].find((el) => el.textContent.includes(${J(name)}))?.click()`);
    await sleep(300);
    assert.equal(await b.evaluate("window.__sameDocument === true"), true, "no page load");
  };
  const cell = (b, row, key) => b.evaluate(`(() => { const tr = [...document.querySelectorAll('tr[data-record-context]')].find((t) => t.textContent.includes(${J(row)})); const td = tr?.querySelector('td[data-column-key="${key}"]'); if (!td) return null;
    return { text: (td.querySelector('.cell-display')?.textContent || td.textContent || '').replace(/\\s+/g, ' ').trim(), state: td.querySelector('.relation-mirror-state')?.getAttribute('title') || null, locked: !!td.querySelector('.relation-locked') }; })()`);
  const waitCell = async (b, row, key, pred, ms = 10000) => { const end = Date.now() + ms; let c; while (Date.now() < end) { c = await cell(b, row, key); if (c && pred(c)) return c; await sleep(100); } return c; };
  const requests = (who, from) => log.slice(from).filter((r) => r.who === who).length;
  const exportCsv = async (b) => {
    await b.evaluate("(() => { window.__csv = null; URL.createObjectURL = (blob) => { blob.text().then((t) => { window.__csv = t; }); return 'blob:test'; }; HTMLAnchorElement.prototype.click = function () {}; const btn = document.createElement('button'); btn.dataset.action = 'export'; btn.hidden = true; document.querySelector('.board-view-region').append(btn); btn.click(); btn.remove(); })()");
    assert.ok(await b.waitFor("typeof window.__csv === 'string'", 8000), "exported");
    return b.evaluate("window.__csv");
  };
  // RFC 4180 parse (a quoted field may hold commas, e.g. "Acme, Globex") → unquoted fields.
  const parseCsv = (text) => { const rows = []; let row = [], f = "", q = false; for (let i = 0; i < text.length; i += 1) { const ch = text[i]; if (q) { if (ch === '"' && text[i + 1] === '"') { f += '"'; i += 1; } else if (ch === '"') q = false; else f += ch; } else if (ch === '"') q = true; else if (ch === ",") { row.push(f); f = ""; } else if (ch === "\n" || ch === "\r") { if (ch === "\r" && text[i + 1] === "\n") i += 1; row.push(f); rows.push(row); row = []; f = ""; } else f += ch; } if (f || row.length) { row.push(f); rows.push(row); } return rows; };
  const csvCell = (csv, row, label) => { const rows = parseCsv(csv.replace(/^﻿/, "")), header = rows[0]; return rows.find((r) => r.includes(row))[header.indexOf(label)]; };
  const VALUE = { total: /3,?150/, outside: /777/, moved: /1,?100/ };

  before(async () => {
    assert.equal(MIRROR_CONFIG_ENABLED, false, "Mirror creation stays blocked in the code under test");
    port = await freePort(); base = `http://localhost:${port}`;
    issuer = await createTokenIssuer();
    entra = { ...issuer.config, redirectUri: `${base}/`, appOrigin: base };
    verify = createEntraVerifier({ ...entra, keySet: issuer.keySet });
    fake = new FakeMongoClient();
    await boot(undefined, { fixture: true });
    for (const who of ["admin", "eve", "mia"]) { browsers[who] = await launch(BROWSER); await browsers[who].open(`${base}/api/v1/health`, { width: 1440 }); await signIn(browsers[who], who, who === "admin"); }
    const { admin, eve, mia } = browsers;
    const mkws = async (name) => (await api(admin, "POST", "/workspaces", { name })).body.workspace;
    ws = { A: await mkws("Hosts space"), B: await mkws("Listed targets"), C: await mkws("Other targets"), F: await mkws("Elsewhere") };
    const userId = async (b) => (await api(b, "GET", "/me")).body.user.id;
    const ids = { eve: await userId(eve), mia: await userId(mia) };
    const members = {};
    const member = async (w, who, role) => { const r = await api(admin, "POST", `/workspaces/${w.id}/members`, { userId: ids[who], role }); assert.equal(r.status, 201, J(r.body)); members[`${who}:${w.name}`] = r.body.member.id; };
    await member(ws.A, "eve", "MEMBER"); await member(ws.F, "eve", "MEMBER"); await member(ws.B, "eve", "VIEWER"); await member(ws.C, "eve", "VIEWER");
    await member(ws.A, "mia", "MEMBER"); await member(ws.F, "mia", "MEMBER"); // mia: never B or C
    rec = { members };
    const cols = [{ key: "serial", label: "Client", type: "text", required: true }, { key: "value", label: "Value", type: "number" }];
    boards = { clientsB: (await api(admin, "POST", `/workspaces/${ws.B.id}/boards`, { name: "Clients B", columns: cols })).body.board, clientsC: (await api(admin, "POST", `/workspaces/${ws.C.id}/boards`, { name: "Clients C", columns: cols })).body.board };
    const madeB = (await api(admin, "POST", `/boards/${boards.clientsB.id}/records/batch`, { records: [["Acme", 1100], ["Globex", 2050]].map(([serial, value]) => ({ values: { serial, value } })) })).body.items;
    const madeC = (await api(admin, "POST", `/boards/${boards.clientsC.id}/records/batch`, { records: [{ values: { serial: "Initech", value: 777 } }] })).body.items;
    const connect = (key, label, boardId) => ({ key, label, type: "connect", link: { boardId }, multiple: true });
    const mirror = (key, label, via) => ({ key, label, type: "mirror", mirror: { via, column: "value", show: "sum" } });
    boards.projects = (await api(admin, "POST", `/workspaces/${ws.A.id}/boards`, { name: "Projects", columns: [{ key: "serial", label: "Project", type: "text", required: true }, connect("client", "Clients", boards.clientsB.id), mirror("total", "Total value", "client"), connect("cc", "Other clients", boards.clientsC.id), mirror("outside", "Other value", "cc")] })).body.board;
    boards.movable = (await api(admin, "POST", `/workspaces/${ws.A.id}/boards`, { name: "Movable", columns: [{ key: "serial", label: "Item", type: "text", required: true }, connect("client", "Clients", boards.clientsB.id), mirror("moved", "Moved value", "client")] })).body.board;
    assert.ok(boards.projects && boards.movable, "fixture boards with Mirror columns");
    assert.equal((await api(admin, "POST", `/boards/${boards.projects.id}/records`, { values: { serial: "Alpha", client: madeB.map((r) => r.id), cc: madeC.map((r) => r.id) } })).status, 201);
    assert.equal((await api(admin, "POST", `/boards/${boards.movable.id}/records`, { values: { serial: "Beta", client: [madeB[0].id] } })).status, 201);
  });
  after(async () => { for (const b of Object.values(browsers)) await b?.close().catch(() => {}); await stop(); });

  test("off: both Mirrors show the fixed off text, no values; Connect names stay; the reader without the linked boards keeps the lock", async (t) => {
    await boot("off");
    const { eve, mia } = browsers;
    assert.equal((await api(eve, "GET", "/features")).body.features.mirrorColumns, "off");
    await openBoard(eve, "Projects");
    for (const key of ["total", "outside"]) {
      const c = await waitCell(eve, "Alpha", key, (x) => x.state === OFF_TEXT);
      assert.equal(c?.state, OFF_TEXT, `${key}: ${J(c)}`);
      assert.doesNotMatch(c.text, /3,?150|777/);
    }
    assert.match((await cell(eve, "Alpha", "client")).text, /Acme.*Globex/, "Connect unaffected");
    await openBoard(mia, "Projects");
    for (const key of ["total", "outside", "client"]) assert.equal((await waitCell(mia, "Alpha", key, (x) => x.locked))?.locked, true, key);
    assert.equal(await mia.evaluate("document.querySelectorAll('.relation-mirror-state').length"), 0);
    assert.doesNotMatch(await mia.evaluate("document.body.textContent"), /Mirror columns|Acme|3,?150|777/);
    t.diagnostic(`off: eve ${J(await cell(eve, "Alpha", "total"))}; mia ${J(await cell(mia, "Alpha", "total"))}`);
  });

  test("workspaces:<A,B>: in-scope Mirror computed, out-of-scope Mirror shows the fixed text; restricted first for the reader without access", async (t) => {
    await boot(`workspaces:${ws.A.id},${ws.B.id}`);
    const { eve, mia } = browsers;
    const f = (await api(eve, "GET", "/features")).body.features;
    assert.equal(f.mirrorColumns, "workspaces");
    assert.doesNotMatch(J(f), new RegExp(`${ws.A.id}|${ws.B.id}`), "no workspace IDs in /features");
    await openBoard(eve, "Projects");
    const total = await waitCell(eve, "Alpha", "total", (x) => VALUE.total.test(x.text));
    assert.match(total?.text || "", VALUE.total, J(total));
    assert.equal(total.state, null);
    const outside = await waitCell(eve, "Alpha", "outside", (x) => x.state === SCOPE_TEXT);
    assert.equal(outside?.state, SCOPE_TEXT, J(outside));
    assert.doesNotMatch(outside.text, /777/);
    await openBoard(mia, "Projects");
    for (const key of ["total", "outside"]) assert.equal((await waitCell(mia, "Alpha", key, (x) => x.locked))?.locked, true, key);
    assert.doesNotMatch(await mia.evaluate("document.body.textContent"), /Mirror columns|Acme|Initech|3,?150|777/);
    await mia.evaluate(`[...document.querySelectorAll('tr[data-record-context]')].find((t) => t.textContent.includes('Alpha'))?.querySelector('[data-action=edit]')?.click()`);
    assert.ok(await mia.waitFor("/Linked board unavailable/.test(document.querySelector('.record-drawer .drawer-relation[data-column-key=total]')?.textContent || '')", 5000), "drawer: Linked board unavailable");
    await mia.evaluate("document.querySelector('.record-drawer [data-action=close-overlay]')?.click()");
    t.diagnostic(`workspaces: eve total ${J(total)}, outside ${J(outside)}`);
  });

  test("CSV export (workspaces mode): the reader without the linked boards gets no Mirror values; the reader with access gets the in-scope value only", async (t) => {
    const { eve, mia } = browsers;
    assert.equal(current.mode.startsWith("workspaces:"), true);
    await openBoard(mia, "Projects");
    await waitCell(mia, "Alpha", "total", (x) => x.locked);
    const csvMia = await exportCsv(mia);
    const miaCells = { total: csvCell(csvMia, "Alpha", "Total value"), outside: csvCell(csvMia, "Alpha", "Other value"), client: csvCell(csvMia, "Alpha", "Clients") };
    for (const k of ["total", "outside", "client"]) assert.equal(miaCells[k], "[restricted]", `${k}: ${miaCells[k]} (owner decision 2026-12-04: always [restricted])`);
    assert.doesNotMatch(csvMia, /3,?150|777|1100|2050|Acme|Globex|Initech|[0-9a-f]{24}/, "no value, name or ID anywhere in her file");
    await openBoard(eve, "Projects");
    await waitCell(eve, "Alpha", "total", (x) => VALUE.total.test(x.text));
    const csvEve = await exportCsv(eve);
    assert.match(csvCell(csvEve, "Alpha", "Total value"), /3,?150/);
    assert.equal(csvCell(csvEve, "Alpha", "Other value"), "[unavailable]", "out of scope: [unavailable], never empty, never the value");
    t.diagnostic(`CSV mia: ${J(miaCells)}; eve total ${csvCell(csvEve, "Alpha", "Total value")}, outside ${csvCell(csvEve, "Alpha", "Other value")}`);
  });

  // ---- 2. an open tab after a change: observations at +3 s, +33 s (no interaction) and after an in-app redraw past the TTL.
  async function observe(t, label, b, who, board, row, key, change, isNew) {
    const from = log.length;
    const t0 = Date.now();
    await change();
    await sleep(3000);
    const at3 = await cell(b, row, key), req3 = requests(who, from);
    while (Date.now() < t0 + 33000) await sleep(500);
    const at33 = await cell(b, row, key), req33 = requests(who, from);
    await redraw(b, board);
    const final = await waitCell(b, row, key, isNew, 10000), reqFinal = requests(who, from);
    const report = { label, at3s: { cell: at3, relatedRequests: req3 }, at33sIdle: { cell: at33, relatedRequests: req33 }, afterRedraw: { cell: final, relatedRequests: reqFinal } };
    t.diagnostic(J(report));
    return report;
  }

  test("2b: host board moved out of scope while the tab is open", async (t) => {
    const { admin, eve } = browsers;
    await openBoard(eve, "Movable");
    assert.match((await waitCell(eve, "Beta", "moved", (x) => VALUE.moved.test(x.text)))?.text || "", VALUE.moved, "in scope first");
    // Observed in run 1: the open tab leaves the moved board (live update; the board is no longer in the workspace on screen), so
    // there is no cached Mirror cell left to go stale. Recorded here, then the board is reopened by its direct link.
    const from = log.length;
    const v = (await api(admin, "GET", `/boards/${boards.movable.id}`)).body.board.version;
    assert.equal((await api(admin, "POST", `/boards/${boards.movable.id}/move`, { expectedVersion: v, workspaceId: ws.F.id })).status, 200);
    await sleep(3000);
    const at3 = await cell(eve, "Beta", "moved");
    const page3 = await eve.evaluate("document.querySelector('.board-view-region')?.textContent || ''");
    const link = `${base}/boards/${boards.movable.publicId ?? boards.movable.id}`;
    await eve.send("Page.navigate", { url: link });
    const reopened = await waitCell(eve, "Beta", "moved", (x) => x.state === SCOPE_TEXT, 15000);
    t.diagnostic(J({ label: "moved out of scope", at3s: { cell: at3, boardStillShown: at3 !== null, oldValueOnScreen: VALUE.moved.test(page3), relatedRequests: requests("eve", from) }, reopenedByLink: { cell: reopened, relatedRequests: requests("eve", from) } }));
    assert.equal(at3 === null || at3.state === SCOPE_TEXT || VALUE.moved.test(at3.text), true, "at 3 s: board left, old value or the new state, nothing else");
    assert.equal(reopened?.state, SCOPE_TEXT, `reopened: ${J(reopened)}`);
    assert.doesNotMatch(reopened.text, VALUE.moved);
  });

  // 2c — REAL SERVER, NOTHING INJECTED, NO USER ACTION. Before the reconnect fix (run on a9bd411) an idle tab kept the old value
  // for 33 s with no /related request; the client now re-asks the open board's Connect / Mirror answers when its live connection
  // comes back after a gap. Measured: time from the restart until the new state is on screen, with the tabs left alone.
  const untilIdle = async (b, row, key, pred, ms = 20000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const c = await cell(b, row, key); if (c && pred(c)) return { cell: c, ms: Date.now() - t0 }; await sleep(100); } return { cell: await cell(b, row, key), ms: null }; };
  test("2c: idle tabs, server restarted workspaces → off → workspaces, no user action: the reconnect brings the new state", async (t) => {
    const { eve, mia } = browsers;
    await openByLink(eve, boards.projects); // by its direct link: after 2b the tab last showed the moved board (workspace F)
    await openByLink(mia, boards.projects);
    assert.match((await waitCell(eve, "Alpha", "total", (x) => VALUE.total.test(x.text)))?.text || "", VALUE.total);
    assert.equal((await waitCell(mia, "Alpha", "total", (x) => x.locked))?.locked, true);
    const sameDoc = async () => (await eve.evaluate("window.__sameDocument === true")) && (await mia.evaluate("window.__sameDocument === true"));
    let from = log.length;
    await boot("off");
    const off = await untilIdle(eve, "Alpha", "total", (x) => x.state === OFF_TEXT);
    const miaOff = await cell(mia, "Alpha", "total");
    t.diagnostic(J({ label: "restart workspaces → off, idle", eve: off, eveRequests: requests("eve", from), mia: miaOff, miaRequests: requests("mia", from) }));
    assert.ok(await sameDoc(), "no page load: the tabs were left alone");
    assert.equal(off.cell?.state, OFF_TEXT, `eve after the restart: ${J(off)}`);
    assert.doesNotMatch(off.cell.text, VALUE.total);
    assert.ok(requests("eve", from) >= 1 && requests("eve", from) <= 3, "bounded: a few /related requests, no loop");
    assert.equal(miaOff?.locked, true, "restricted first: mia keeps the lock");
    assert.equal(miaOff.state, null);
    from = log.length;
    await boot(`workspaces:${ws.A.id},${ws.B.id}`);
    const back = await untilIdle(eve, "Alpha", "total", (x) => VALUE.total.test(x.text));
    const outside = await cell(eve, "Alpha", "outside");
    await sleep(1500); // mia's own reconnect has had time to answer too
    const miaBack = await cell(mia, "Alpha", "total");
    t.diagnostic(J({ label: "restart off → workspaces, idle", eve: back, eveOutside: outside, eveRequests: requests("eve", from), mia: miaBack, miaRequests: requests("mia", from) }));
    assert.ok(await sameDoc(), "no page load");
    assert.match(back.cell?.text || "", VALUE.total, `eve (authorized): value again: ${J(back)}`);
    assert.equal(outside?.state, SCOPE_TEXT, "the unlisted target stays out of scope");
    assert.equal(miaBack?.locked, true, "mia: still restricted, never a value");
    assert.doesNotMatch(await mia.evaluate("document.querySelector('.board-view-region')?.textContent || ''"), /Acme|Globex|Initech|3,?150|777|Mirror columns/);
    assert.ok(requests("mia", from) <= 3, "bounded for mia too");
  });

  test("2a: the reader's access to the linked board removed while the tab is open (back to workspaces mode first)", async (t) => {
    const { admin, eve } = browsers;
    await boot(`workspaces:${ws.A.id},${ws.B.id}`);
    await openByLink(eve, boards.projects); // by its direct link: after 2b the tab last showed the moved board (workspace F)
    assert.match((await waitCell(eve, "Alpha", "total", (x) => VALUE.total.test(x.text)))?.text || "", VALUE.total);
    const r = await observe(t, "linked-board access removed", eve, "eve", "Projects", "Alpha", "total", async () => {
      assert.equal((await api(admin, "DELETE", `/workspaces/${ws.B.id}/members/${rec.members[`eve:${ws.B.name}`]}`)).status, 200);
    }, (x) => x.locked);
    assert.equal(r.afterRedraw.cell?.locked, true, "after the TTL the next request shows the lock");
    assert.doesNotMatch(r.afterRedraw.cell.text, VALUE.total);
    assert.doesNotMatch(await eve.evaluate("document.querySelector('.board-view-region')?.textContent || ''"), /Acme|Globex|3,?150/, "names learned earlier are gone too");
    assert.ok(r.at3s.cell.locked || VALUE.total.test(r.at3s.cell.text), "at 3 s: the old value or the lock, nothing else");
  });
});
