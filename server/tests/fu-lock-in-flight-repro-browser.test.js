// FU-LOCK-IN-FLIGHT, REPRODUCTION (observations, not a specification) in the REAL app, in a headless browser (Chrome/Edge),
// through the Entra test server (fake MongoDB, ACCESS_POLICY=development_shared, synthetic data only).
//
// "Locking while an edit is being sent gives no warning; if that save fails, the edit can be lost."
// For each scenario this file RECORDS what the browser and the server hold; it asserts only its own setup, so it runs the same on
// the code before the fix (3f8c0a4) and after it. The specification is fu-lock-in-flight-browser.test.js.
//   an edit is typed, its save is HELD (support/lock-in-flight.js), the person clicks Lock (or Sign out) and — when a question is
//   asked — goes ahead; the save is then released as a late success / a refusal / a lost answer; the same person, or another
//   one, signs in (Microsoft sign-in reloads the page: reproduced by opening the page again).
// Each observation is printed as a line "OBS {json}" and, with JARC_LIF_OBS=<file>, appended to that file.
// Skipped when no Chrome or Edge is installed (set JARC_TEST_BROWSER to use a specific one).
const { test, describe, before, after, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path");
const { spawn } = require("child_process");
const { findBrowser, launch, sleep, freePort, waitForServer } = require("./support/headless-browser");
const { harness, OLD } = require("./support/lock-in-flight");

const BROWSER = findBrowser();
const A = ["0c0c0c0c-0000-4000-8000-0000000000f1", "Ana Repro", "ana.lif@example.invalid"], B = ["0c0c0c0c-0000-4000-8000-0000000000f2", "Ben Repro", "ben.lif@example.invalid"];
const record = (scenario, obs) => { const line = `OBS ${JSON.stringify({ scenario, ...obs })}`; console.log(line); if (process.env.JARC_LIF_OBS) fs.appendFileSync(process.env.JARC_LIF_OBS, `${line}\n`); };

describe("FU-LOCK-IN-FLIGHT reproduction: Lock / Sign out while an edit's save is on its way (observations)", { skip: BROWSER ? false : "no Chrome or Edge installed" }, () => {
  let server, base, b, ws, h, n = 0;
  before(async () => {
    const port = await freePort();
    base = `http://localhost:${port}`;
    server = spawn(process.execPath, [path.join(__dirname, "support", "entra-server.js"), String(port), "shared"], { stdio: "ignore" });
    await waitForServer(base, { child: server });
    b = await launch(BROWSER); h = harness(b, { base, getWorkspace: () => ws });
    await b.open(`${base}/api/v1/health`, { width: 1440 }); await h.signIn(...A);
    ws = (await h.api("POST", "/workspaces", { name: "LIF repro" })).body.workspace;
  });
  after(async () => { await b?.close(); server?.kill(); });
  afterEach(async () => { await h?.unhook(); });

  // One scenario. verb: "lock-session" | "request-logout"; outcome: how the held save ends; next: who signs in afterwards.
  async function scenario(name, { verb = "lock-session", outcome, next = A }) {
    const mark = `ZZ-LIF-REPRO-${++n}-${outcome}`, boardName = `LIF repro ${n}`;
    await b.open(`${base}/api/v1/health`, { width: 1440 }); await h.signIn(...A);
    const board = await h.makeBoard(boardName);
    await h.openBoard(boardName);
    const keysBefore = (await h.storage(mark)).keys;
    await h.hold();
    await h.editHeld(mark);
    const obs = { mark, verb, outcome, inFlight: { chip: await h.chip(), cellShows: await b.evaluate(`document.querySelector(${JSON.stringify(h.cellSel("R-2", "notes"))})?.innerText.trim()`), storageHits: (await h.storage(mark)).hits } };
    await h.clickAction(verb); await sleep(500);
    obs.asked = await h.dialog();
    obs.lockedAtOnce = !obs.asked && Boolean(await h.gate());
    if (obs.asked) { await h.confirmDialog().catch(() => {}); await sleep(500); }
    if (verb === "lock-session") {
      obs.gateWhileInFlight = await h.gate();
      obs.pageHasValueWhileLocked = (await h.pageText()).includes(mark);
      const writesBefore = await h.serverWrites();
      await h.release(outcome); await sleep(3000);
      obs.afterOutcome = { gate: await h.gate(), toasts: await h.toasts(), pageHasValue: (await h.pageText()).includes(mark), unconfirmedFlag: await b.evaluate("!!window.jarcStorage?.unconfirmed"), server: await h.serverNotes(board.id), writesReachedServer: (await h.serverWrites()) - writesBefore, sessionStillValid: await h.sessionStatus(), held: await h.held() };
      const s = await h.storage(mark);
      obs.afterOutcome.storageHits = s.hits; obs.afterOutcome.newStorageKeys = { local: s.keys.local.filter((k) => !keysBefore.local.includes(k)), session: s.keys.session.filter((k) => !keysBefore.session.includes(k)), databases: s.keys.databases.filter((k) => !keysBefore.databases.includes(k)) };
    } else {
      // Sign out leaves the page (Microsoft's sign-out address): the held save never leaves the browser.
      await sleep(2500);
      obs.afterSignOut = { url: await b.evaluate("location.href").catch(() => "(unreadable)") };
      await b.open(`${base}/api/v1/health`, { width: 1440 });
      obs.afterSignOut.sessionStatus = await h.sessionStatus();
      obs.afterSignOut.storageHits = (await h.storage(mark)).hits;
    }
    // The next sign-in (the same person, or another one): Microsoft sign-in ends with a page reload.
    await b.open(`${base}/api/v1/health`, { width: 1440 }); await h.signIn(...next);
    await h.openBoard(boardName);
    await sleep(1500);
    obs.afterSignIn = { who: next[1], cellShows: await b.evaluate(`document.querySelector(${JSON.stringify(h.cellSel("R-2", "notes"))})?.innerText.trim()`), chip: await h.chip(), toasts: await h.toasts(), dialog: await h.dialog(), server: await h.serverNotes(board.id), storageHits: (await h.storage(mark)).hits };
    record(name, obs);
    assert.ok([mark, OLD].includes(obs.afterSignIn.server), "the server holds either the old or the typed value");
    return obs;
  }

  test("Lock, then the save succeeds late", () => scenario("lock / late success", { outcome: "pass" }));
  test("Lock, then the server refuses the save (400)", () => scenario("lock / refused", { outcome: "refuse" }));
  test("Lock, then the answer is lost (the server saved it)", () => scenario("lock / answer lost", { outcome: "lost" }));
  test("Lock, the save is refused, then ANOTHER person signs in", () => scenario("lock / refused / other person", { outcome: "refuse", next: B }));
  test("Lock, the answer is lost, then ANOTHER person signs in", () => scenario("lock / answer lost / other person", { outcome: "lost", next: B }));
  test("Sign out while the save is on its way", () => scenario("sign out / in flight", { verb: "request-logout", outcome: "pass" }));
});
