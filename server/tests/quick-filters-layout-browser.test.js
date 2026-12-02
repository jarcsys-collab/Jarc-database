// Quick / Advanced filter panels in the REAL app in a headless browser (fake MongoDB, Entra test sign-in): viewport-safe placement at
// 1536×730 and 390×800, bounded heights with header and footer visible, the switch links keep the conditions both ways, keyboard
// (focus starts on the Show choice, Tab stays in the panel, Escape closes). Synthetic data only. Skipped without Chrome or Edge.
// Run only under the shared lock (browser suites).
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { spawn } = require("child_process");
const { findBrowser, launch, freePort, waitForServer } = require("./support/headless-browser");

const BROWSER = findBrowser();
const OID = "0d0d0d0d-0000-4000-8000-000000000081";

describe("Quick / Advanced filter panels: layout (real app, headless browser)", { skip: BROWSER ? false : "no Chrome or Edge installed" }, () => {
  let server, base, b, board;
  const signIn = () => b.evaluate(`(async () => {
    const start = await (await fetch("/api/v1/auth/sign-in/start", { method: "POST" })).json();
    const { token } = await (await fetch("/__test/id-token?oid=${OID}&name=layout&email=layout@example.invalid&admin=1&nonce=" + start.nonce)).json();
    await fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) });
  })()`);
  const api = (method, p, body) => b.evaluate(`(async () => { const { csrfToken } = await (await fetch("/api/v1/auth/session")).json(); const r = await fetch("/api/v1${p}", { method: "${method}", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken }, body: ${body === undefined ? "undefined" : JSON.stringify(JSON.stringify(body))} }); return { status: r.status, body: await r.json().catch(() => null) }; })()`);
  const openBoard = async (width, height) => {
    await b.open(`${base}/`, { width, height });
    assert.ok(await b.waitFor("!!document.querySelector('#sidebar .tree-item') || !!document.querySelector('.tree-item')", 15000), "app shown");
    await b.evaluate(`[...document.querySelectorAll('.tree-item')].find((el) => el.textContent.includes('Layout board'))?.click()`);
    assert.ok(await b.waitFor("document.querySelectorAll('tr[data-record-context]').length > 0", 15000), "rows");
  };
  const openQuick = async () => {
    await b.evaluate(`document.querySelector('.board-tools [data-action="toolbar-menu"][data-menu="filter"]').click()`);
    assert.ok(await b.waitFor("!!document.querySelector('.quick-filter-panel .quick-filter-foot')", 8000), "Quick filters open");
  };
  // The panel's box, the viewport, and whether its header / footer are fully inside both.
  const geometry = (sel) => b.evaluate(`(() => { const p = document.querySelector(${JSON.stringify(sel)}); if (!p) return null; const r = p.getBoundingClientRect(), box = (s) => { const e = p.querySelector(s); if (!e) return null; const x = e.getBoundingClientRect(); return { top: x.top, bottom: x.bottom, left: x.left, right: x.right }; };
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, w: innerWidth, h: innerHeight, head: box('.quick-filter-head'), foot: box('.quick-filter-foot, .view-filter-footer'), lists: [...p.querySelectorAll('.quick-values')].map((v) => v.clientHeight) }; })()`);
  const inside = (g, margin = 0) => g.left >= margin - 0.5 && g.top >= -0.5 && g.right <= g.w - margin + 0.5 && g.bottom <= g.h + 0.5;

  before(async () => {
    const port = await freePort();
    base = `http://localhost:${port}`;
    server = spawn(process.execPath, [path.join(__dirname, "support", "entra-server.js"), String(port)], { stdio: "ignore" });
    await waitForServer(base, { child: server });
    b = await launch(BROWSER);
    await b.open(`${base}/api/v1/health`, { width: 1536, height: 730 });
    await signIn();
    const ws = (await api("POST", "/workspaces", { name: "Layout space" })).body.workspace;
    const columns = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "state", label: "State", type: "status", options: ["Open", "Doing", "Done"] }, ...Array.from({ length: 9 }, (_, i) => ({ key: `t${i}`, label: `Text ${i}`, type: "text" }))];
    board = (await api("POST", `/workspaces/${ws.id}/boards`, { name: "Layout board", columns })).body.board;
    const records = Array.from({ length: 24 }, (_, i) => ({ values: { serial: `Item ${i}`, state: ["Open", "Doing", "Done"][i % 3], ...Object.fromEntries(Array.from({ length: 9 }, (_, k) => [`t${k}`, `value ${i % 8}`])) } }));
    assert.equal((await api("POST", `/boards/${board.id}/records/batch`, { records })).status, 201);
  });
  after(async () => { await b?.close().catch(() => {}); server?.kill(); });

  for (const [width, height] of [[1536, 730], [390, 800]]) {
    test(`${width}×${height}: Quick filters inside the viewport, bounded, header and footer visible; no Show column`, async () => {
      await openBoard(width, height);
      await openQuick();
      const g = await geometry(".quick-filter-panel");
      assert.ok(inside(g, width <= 600 ? 12 : 0), JSON.stringify(g));
      if (width <= 600) { assert.ok(Math.abs(g.left - 12) <= 1 && Math.abs(g.w - 12 - g.right) <= 1, `full width minus margins: ${JSON.stringify(g)}`); }
      else assert.ok(g.right - g.left <= 861, "at most 860 px wide");
      assert.ok(g.bottom - g.top <= g.h - 24 + 1, "max height within the viewport");
      for (const part of [g.head, g.foot]) assert.ok(part && part.top >= g.top - 0.5 && part.bottom <= Math.min(g.bottom, g.h) + 0.5, `visible: ${JSON.stringify(part)}`);
      assert.ok(g.lists.every((h) => h <= 230), `each list bounded: ${g.lists}`);
      assert.equal(await b.evaluate("document.querySelectorAll('.quick-filter-panel .quick-col[data-key=\"\"]').length"), 0, "Show is not a column");
      assert.ok(await b.evaluate("!!document.querySelector('.quick-filter-panel .quick-show [data-action=qf-show]')"), "Show reachable");
      // More columns than fit: the strip scrolls sideways; › moves it.
      const before = await b.evaluate("document.querySelector('.quick-filter-panel .quick-cols').scrollLeft");
      await b.evaluate("document.querySelector('.quick-filter-panel .quick-step[data-dir=\"1\"]').click()");
      assert.ok(await b.waitFor(`document.querySelector('.quick-filter-panel .quick-cols').scrollLeft > ${before}`, 3000), "› scrolls the columns");
      await b.key("Escape");
      assert.ok(await b.waitFor("!document.querySelector('.quick-filter-panel')", 3000), "Escape closes");
    });
  }

  test("keyboard: focus starts on the Show choice; Tab stays in the panel; Enter toggles a value", async () => {
    await openBoard(1536, 730);
    await openQuick();
    assert.ok(await b.waitFor("document.activeElement?.matches('.quick-filter-panel [data-action=qf-show][data-value=all]')", 3000), "focus on All records");
    for (let i = 0; i < 6; i += 1) await b.key("Tab", "Tab");
    assert.ok(await b.evaluate("!!document.activeElement?.closest('.quick-filter-panel')"), "focus stays in the panel");
    await b.evaluate("document.querySelector('.quick-filter-panel [data-action=qf-value][data-key=state][data-value=Done]').focus()");
    await b.key("Enter");
    assert.ok(await b.waitFor("document.querySelector('.quick-filter-panel [data-action=qf-value][data-key=state][data-value=Done]')?.getAttribute('aria-checked') === 'true'", 5000), "Enter chose Done");
    assert.ok(await b.waitFor("/Showing 8 of 24 records/.test(document.querySelector('.quick-filter-panel .quick-filter-count').textContent)", 8000), "the header counts the result");
    await b.key("Escape");
  });

  test("switch links keep the conditions: Quick → Advanced shows them; Advanced → Quick shows the same choice", async () => {
    await openBoard(1536, 730);
    await openQuick();
    if (await b.evaluate("document.querySelector('.quick-filter-panel [data-action=qf-value][data-key=state][data-value=Done]')?.getAttribute('aria-checked') !== 'true'")) {
      await b.evaluate("document.querySelector('.quick-filter-panel [data-action=qf-value][data-key=state][data-value=Done]').click()");
      assert.ok(await b.waitFor("document.querySelector('.quick-filter-panel [data-action=qf-value][data-key=state][data-value=Done]')?.getAttribute('aria-checked') === 'true'", 5000));
    }
    await b.evaluate("document.querySelector('.quick-filter-panel .quick-switch').click()");
    assert.ok(await b.waitFor("!!document.querySelector('form.view-filter-panel .view-filter-rule')", 5000), "Advanced filters open");
    const rule = await b.evaluate("(() => { const r = document.querySelector('form.view-filter-panel .view-filter-rule'); return { key: r.querySelector('[name=key]').value, cmp: r.querySelector('[name=cmp]').value, values: [...(r.querySelector('[name=values]')?.selectedOptions || [])].map((o) => o.value), join: r.querySelector('.view-filter-join').textContent }; })()");
    assert.deepEqual(rule, { key: "state", cmp: "in", values: ["Done"], join: "Where" });
    const g = await geometry("form.view-filter-panel");
    assert.ok(inside(g), JSON.stringify(g)); assert.ok(g.foot && g.foot.bottom <= g.h + 0.5, "footer visible");
    await b.evaluate("document.querySelector('form.view-filter-panel [data-action=view-filter-quick]').click()");
    assert.ok(await b.waitFor("document.querySelector('.quick-filter-panel [data-action=qf-value][data-key=state][data-value=Done]')?.getAttribute('aria-checked') === 'true'", 8000), "Quick filters show the same choice");
    await b.key("Escape");
  });

  test("390×800: Advanced filters full width minus margins, inside the viewport", async () => {
    await openBoard(390, 800);
    await openQuick();
    await b.evaluate("document.querySelector('.quick-filter-panel .quick-switch').click()");
    assert.ok(await b.waitFor("!!document.querySelector('form.view-filter-panel')", 5000));
    const g = await geometry("form.view-filter-panel");
    assert.ok(inside(g, 12), JSON.stringify(g));
    await b.key("Escape");
  });
});
