// R5-FORM regression in the REAL app, in headless browsers (Chrome/Edge), on the Entra test server (fake MongoDB, synthetic
// data only). Render rehearsal 2026-12-07: a form set to "Add new records to: The board's first group" was submitted while the
// board was open in another tab; the record didn't appear until a reload, then showed under "No group · Saved without a
// group", and the first group's count left it out.
//
// Expected: within the live-update window (no reload) the record appears in the board's FIRST group's section, that group's
// count includes it, and no "No group" section appears.
// Negative control: on 62a2906 (before the fix) the form's record is saved with groupId null, so this test fails: the record
// is missing from the first group (shown under "No group", or not at all).
// Skipped when no Chrome or Edge is installed (set JARC_TEST_BROWSER to use a specific one).
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");
const { findBrowser, launch, freePort, waitForServer } = require("./support/headless-browser");

const BROWSER = findBrowser();
const OIDS = { ana: "0a0a0a0a-0000-4000-8000-0000000005a1", ben: "0b0b0b0b-0000-4000-8000-0000000005b2" };
const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "note", label: "Note", type: "text" }];
const BOARD_NAME = "ZZ R5 Form board";
const GROUPS = [{ name: "ZZ Alpha" }, { name: "ZZ Beta" }];
const LIVE_WINDOW_MS = 6000; // the window the live-update browser tests use (live-ui.test.js)

describe("R5-FORM: a first-group form submission appears in the first group of an open board (real app, headless browsers)", { skip: BROWSER ? false : "no Chrome or Edge installed" }, () => {
  let server, base, ana, ben, board, form;
  // Signing in from a page that isn't the app (the health endpoint), as live-ui.test.js does.
  const signIn = (b, who, name) => b.evaluate(`(async () => {
    const start = await (await fetch("/api/v1/auth/sign-in/start", { method: "POST" })).json();
    const { token } = await (await fetch("/__test/id-token?oid=${OIDS[who]}&name=${encodeURIComponent(name)}&email=${who}@example.invalid&nonce=" + start.nonce)).json();
    await fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) });
  })()`);
  const api = (b, method, p, body) => b.evaluate(`(async () => { const { csrfToken } = await (await fetch("/api/v1/auth/session")).json(); const r = await fetch("/api/v1${p}", { method: "${method}", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken }${body ? `, body: ${JSON.stringify(JSON.stringify(body))}` : ""} }); let json = null; try { json = await r.json(); } catch {} return { status: r.status, body: json }; })()`);
  const sectionSel = (groupName) => `tbody.board-group[data-group=${JSON.stringify(groupName)}]`;
  const rowSel = (serial) => `[aria-label=${JSON.stringify(`Item: ${serial}`)}]`;
  const groupCount = (b, groupName) => b.evaluate(`(() => { const t = document.querySelector(${JSON.stringify(`${sectionSel(groupName)} .group-count`)})?.textContent || ""; const m = t.match(/\\d+/); return m ? Number(m[0]) : null; })()`);
  // Where the record is drawn right now: "first" (the first group's section), "loose" (No group), "other", or "absent".
  const whereIs = (b, serial) => b.evaluate(`(() => {
    const row = document.querySelector(${JSON.stringify(rowSel(serial))});
    if (!row) return "absent";
    const body = row.closest("tbody.board-group");
    if (!body) return "other";
    if (body.classList.contains("is-loose")) return "loose";
    return body.dataset.group === ${JSON.stringify(GROUPS[0].name)} ? "first" : "other:" + body.dataset.group;
  })()`);

  before(async () => {
    const port = await freePort();
    base = `http://localhost:${port}`;
    server = spawn(process.execPath, [path.join(__dirname, "support", "entra-server.js"), String(port), "shared"], { stdio: "ignore" });
    await waitForServer(base, { child: server });
    ana = await launch(BROWSER); ben = await launch(BROWSER);
    await ana.open(`${base}/api/v1/health`, { width: 1280 }); await signIn(ana, "ana", "ZZ Ana");
    await ben.open(`${base}/api/v1/health`, { width: 1280 }); await signIn(ben, "ben", "ZZ Ben");
    const ws = (await api(ana, "POST", "/workspaces", { name: "ZZ R5 Live" })).body.workspace;
    const made = await api(ana, "POST", `/workspaces/${ws.id}/boards`, { name: BOARD_NAME, columns: COLUMNS, groups: GROUPS });
    assert.equal(made.status, 201, JSON.stringify(made.body)); board = made.body.board;
    // Two records already in the first group, one in the second: the first group's count starts at 2.
    for (const [serial, g] of [["ZZ seed A1", 0], ["ZZ seed A2", 0], ["ZZ seed B1", 1]]) assert.equal((await api(ana, "POST", `/boards/${board.id}/records`, { values: { serial }, groupId: board.groups[g].id })).status, 201);
    // "Add new records to: The board's first group" (FormsPanel: value "" → groupId null).
    const f = await api(ana, "POST", `/boards/${board.id}/forms`, { name: "ZZ First group form", status: "published", groupId: null, fields: [{ key: "serial" }, { key: "note" }], confirmation: "Thanks" });
    assert.equal(f.status, 201, JSON.stringify(f.body)); form = f.body.form;
    assert.equal(form.groupId, null, "the first-group setting");
  });
  after(async () => { await ana?.close(); await ben?.close(); server?.kill(); });

  test("the record appears in the FIRST group's section within the live window, its count includes it, and there is no No group section", async () => {
    await ana.open(`${base}/`, { width: 1280, height: 860 });
    assert.ok(await ana.waitFor("!!document.querySelector('.app-shell')", 8000), "app shown");
    await ana.evaluate(`[...document.querySelectorAll('#sidebar .tree-item')].find((el) => el.textContent.includes(${JSON.stringify(BOARD_NAME)}))?.click()`);
    assert.ok(await ana.waitFor(`!!document.querySelector(${JSON.stringify(`${sectionSel(GROUPS[0].name)} ${rowSel("ZZ seed A1")}`)})`, 8000), "board open, grouped, with the first group's records");
    assert.ok(await ana.waitFor("document.querySelector('.save-state')?.dataset.state === 'live'", 8000), "live updates connected");
    assert.equal(await groupCount(ana, GROUPS[0].name), 2, "the first group starts with its 2 records");
    assert.equal(await ana.evaluate("!!document.querySelector('tbody.board-group.is-loose')"), false, "no No group section before the submission");
    await ana.evaluate("window.__r5NoReload = true"); // a reload would wipe this

    // Ben (another employee) submits the form; Ana's open board must pick it up by itself.
    const serial = "ZZ R5 submitted";
    const r = await api(ben, "POST", `/forms/${form.id}/submit`, { submissionKey: crypto.randomUUID(), values: { serial, note: "from the form" } });
    assert.equal(r.status, 201, JSON.stringify(r.body));

    const inFirst = await ana.waitFor(`!!document.querySelector(${JSON.stringify(`${sectionSel(GROUPS[0].name)} ${rowSel(serial)}`)})`, LIVE_WINDOW_MS);
    const where = await whereIs(ana, serial);
    assert.ok(inFirst, `R5-FORM: within ${LIVE_WINDOW_MS} ms (no reload) the submitted record must be in the first group "${GROUPS[0].name}"; it is ${where === "loose" ? 'under "No group · Saved without a group"' : where === "absent" ? "not on the open board at all" : `elsewhere (${where})`}. Stored groupId: ${JSON.stringify(r.body.record.groupId)} (expected ${board.groups[0].id}).`);
    assert.ok(await ana.waitFor(`(() => { const t = document.querySelector(${JSON.stringify(`${sectionSel(GROUPS[0].name)} .group-count`)})?.textContent || ""; return /\\b3\\b/.test(t); })()`, 2000), `R5-FORM: the first group's count must include the new record (3); shows ${await groupCount(ana, GROUPS[0].name)}`);
    assert.equal(await ana.evaluate("!!document.querySelector('tbody.board-group.is-loose')"), false, 'R5-FORM: no "No group" section may appear for a first-group form submission');
    assert.equal(await groupCount(ana, GROUPS[1].name), 1, "the second group is untouched");
    assert.equal(await ana.evaluate("window.__r5NoReload === true"), true, "shown without a page reload");
  });
});
