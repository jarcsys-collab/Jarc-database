// FU-LOCK-IN-FLIGHT, SPECIFICATION in the REAL app, in a headless browser (Chrome/Edge), through the Entra test server (fake
// MongoDB, ACCESS_POLICY=development_shared, synthetic data only: ZZ-… marks, example.invalid people).
//
// "Locking while an edit is being sent gives no warning; if that save fails, the edit can be lost."
// An edit is typed and its save is HELD at the page's fetch (support/lock-in-flight.js), so it is on its way for the app. Then:
//   1. Lock and Sign out ASK first, in words that never call the save cancelled or lost; Cancel keeps the person signed in.
//   2. After "Lock anyway" the sign-in screen tells a late success, a refusal, a lost answer and a conflict apart, with no typed
//      value on it and no message behind it; a refused or unanswered save keeps the PE-3 wording.
//   3. A session the server ends locks AT ONCE: with the warning open, with the note showing, or with nothing asked at all.
//   4. Nothing is kept or sent again: no new storage key, the typed value nowhere in this browser's storage unless the server
//      saved it (then only in the board's saved copy), each save reaches the server at most once, no record is created twice, and
//      the next person to sign in sees nothing of it.
// Microsoft sign-in ends with a page reload: reproduced by opening the page again (Lock is client-only: the session stays valid).
// The observations made BEFORE the fix are fu-lock-in-flight-repro-browser.test.js. The controller side is fu-lock-in-flight.test.js.
// Skipped when no Chrome or Edge is installed (set JARC_TEST_BROWSER to use a specific one).
const { test, describe, before, after, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { spawn } = require("child_process");
const { findBrowser, launch, sleep, freePort, waitForServer } = require("./support/headless-browser");
const { harness, OLD } = require("./support/lock-in-flight");

const BROWSER = findBrowser();
const A = ["0c0c0c0c-0000-4000-8000-0000000000a1", "Ana Lockspec", "ana.lockspec@example.invalid"], B = ["0c0c0c0c-0000-4000-8000-0000000000a2", "Ben Lockspec", "ben.lockspec@example.invalid"];
const BASE = "Use your Microsoft 365 work account to open your workspaces.";
const NOTE = {
  sending: `${BASE} A change was still being sent when you locked, and locking didn't cancel it. This screen will say whether it was saved once the server answers.`,
  saved: `${BASE} The change that was still being sent when you locked was saved.`,
  unknown: `${BASE} JARC can't tell from this screen whether the change that was still being sent when you locked was saved: check the board after you sign in.`,
  refused: `${BASE} A change you made couldn't be saved and will be lost when you sign in: it is discarded, not saved.`, // PE-3
  unconfirmed: `${BASE} JARC couldn't confirm whether a change you made was saved. It will be lost from this page when you sign in: check the board before making it again.` // PE-3
};
const ANY_NOTE = /still being sent|was saved\.|can't tell|couldn't be saved|couldn't confirm/;
const CLAIMS_CANCELLED = /\b(is|was|were|been|be|gets?|got) cancell?ed\b|\bcancels (it|the|your)\b|\bwill cancel\b/i;
const CACHE = "indexedDB:jarc-board-cache/snapshots"; // the board's saved copy (an existing feature): only what the server saved

describe("FU-LOCK-IN-FLIGHT: Lock / Sign out while an edit's save is on its way (real app, headless browser)", { skip: BROWSER ? false : "no Chrome or Edge installed" }, () => {
  let server, base, b, ws, h, n = 0;
  before(async () => {
    const port = await freePort();
    base = `http://localhost:${port}`;
    server = spawn(process.execPath, [path.join(__dirname, "support", "entra-server.js"), String(port), "shared"], { stdio: "ignore" });
    await waitForServer(base, { child: server });
    b = await launch(BROWSER); h = harness(b, { base, getWorkspace: () => ws });
    await b.open(`${base}/api/v1/health`, { width: 1440 }); await h.signIn(...A);
    ws = (await h.api("POST", "/workspaces", { name: "LIF spec" })).body.workspace;
  });
  after(async () => { await b?.close(); server?.kill(); });
  afterEach(async () => { await h?.unhook(); });

  const cellShows = (serial = "R-2") => b.evaluate(`document.querySelector(${JSON.stringify(h.cellSel(serial, "notes"))})?.innerText.trim()`);
  const gateText = async () => (await h.gate())?.text;
  const waitGate = (text, ms = 10000) => b.waitFor(`document.querySelector("main.entra-login .entra-text")?.textContent === ${JSON.stringify(text)}`, ms);
  const newKeys = (now, then) => ({ local: now.local.filter((k) => !then.local.includes(k)), session: now.session.filter((k) => !then.session.includes(k)), databases: now.databases.filter((k) => !then.databases.includes(k)) });
  const NO_KEYS = { local: [], session: [], databases: [] };
  // Person A, a new board with R-0…R-3 open, record writes held. Returns what the later checks compare with.
  async function start(outcomeName) {
    const mark = `ZZ-LIF-SPEC-${++n}-${outcomeName}`, boardName = `LIF spec ${n}`;
    await b.open(`${base}/api/v1/health`, { width: 1440 }); assert.equal(await h.signIn(...A), 201);
    const board = await h.makeBoard(boardName);
    await h.openBoard(boardName);
    const keys = (await h.storage(mark)).keys, writes = await h.serverWrites();
    await h.hold();
    return { mark, boardName, board, keys, writes };
  }
  // Lock is clicked while the save is held: the question comes first; "Lock anyway" then shows the sign-in screen.
  async function lockAnyway() {
    await h.clickAction("lock-session");
    assert.ok(await b.waitFor("!!document.querySelector('#overlay-root .confirm-modal')", 5000), "Lock asks first");
    assert.equal(await h.gate(), null, "not locked before the answer");
    const asked = await h.dialog();
    assert.equal(asked.confirm, "Lock anyway");
    await h.confirmDialog();
    assert.ok(await b.waitFor("!!document.querySelector('main.entra-login')", 5000), "locked after 'Lock anyway'");
    return asked;
  }
  // Signing in again (the same person or another one): the page is loaded anew, as Microsoft sign-in does.
  async function signInAgain(who, boardName) {
    await b.open(`${base}/api/v1/health`, { width: 1440 }); assert.equal(await h.signIn(...who), 201);
    await h.openBoard(boardName);
    await sleep(1200);
  }
  // Behind the sign-in screen: the typed value is nowhere on the page, no message is shown, nothing new is stored.
  async function nothingShownOrKept(s, { saved }) {
    assert.equal((await h.pageText()).includes(s.mark), false, "the typed value is nowhere on the sign-in screen");
    assert.equal(await h.toasts(), "", "no message behind the sign-in screen");
    assert.equal(await h.dialog(), null, "no dialog behind the sign-in screen");
    const kept = await h.storage(s.mark);
    assert.deepEqual(newKeys(kept.keys, s.keys), NO_KEYS, "no new localStorage / sessionStorage key and no new IndexedDB database");
    if (saved) assert.deepEqual(kept.hits.filter((x) => x !== CACHE), [], "the value is stored only as the board's saved copy, once the server saved it");
    else assert.deepEqual(kept.hits, [], "a value the server didn't save is nowhere in this browser's storage");
  }

  test("1. Lock with a save on its way ASKS first, never says 'cancelled' or 'lost'; Cancel stays signed in and the save completes once", async () => {
    const s = await start("cancel");
    await h.editHeld(s.mark);
    assert.equal(await h.chip(), "saving");
    await h.clickAction("lock-session");
    assert.ok(await b.waitFor("!!document.querySelector('#overlay-root .confirm-modal')", 5000), "Lock asks first");
    const asked = await h.dialog();
    assert.equal(asked.title, "Lock while a change is being saved?");
    assert.match(asked.text, /A change is still being sent to the server\. Locking doesn't cancel it: if the server accepts it, it is saved\./);
    assert.match(asked.text, /If the server refuses it, it is not saved and can't be retried after you lock; if no answer comes back, it may or may not have been saved\./);
    assert.match(asked.text, /To be sure, choose Cancel and wait until the save status says Saved\./);
    assert.doesNotMatch(asked.text, CLAIMS_CANCELLED);
    assert.doesNotMatch(asked.text, /discarded|is lost|will be lost/, "a save on its way is never called lost before its answer");
    assert.equal(asked.text.includes(s.mark), false, "the question doesn't quote what was typed");
    assert.deepEqual([asked.confirm, asked.cancel, asked.retry], ["Lock anyway", true, false]);
    assert.equal(await h.gate(), null, "not locked while the question is open");
    await h.cancelDialog();
    assert.ok(await b.waitFor("!document.querySelector('#overlay-root .confirm-modal')", 3000), "Cancel closes the question");
    assert.equal(await h.gate(), null, "still signed in after Cancel");
    assert.equal(await cellShows(), s.mark, "the edit is still shown");
    await h.release("pass");
    assert.ok(await h.waitServerNotes(s.board.id, s.mark), "the save completed");
    assert.ok(await b.waitFor("!['saving', 'error', 'offline', 'unconfirmed'].includes(document.querySelector('.save-state')?.dataset.state)", 5000), "the save status settles");
    await sleep(800);
    assert.equal((await h.serverWrites()) - s.writes, 1, "sent once");
    // Nothing on its way any more: Lock locks at once, as before, with only the usual text.
    await h.clickAction("lock-session");
    assert.ok(await b.waitFor("!!document.querySelector('main.entra-login')", 5000), "locked at once");
    assert.deepEqual(await h.gate(), { state: "signed-out", text: BASE });
  });

  test("2. Lock anyway, then a LATE SUCCESS: 'still being sent' becomes 'was saved'; sent once; the same person finds it saved", async () => {
    const s = await start("pass");
    await h.editHeld(s.mark);
    await lockAnyway();
    assert.deepEqual(await h.gate(), { state: "signed-out", text: NOTE.sending });
    assert.doesNotMatch(NOTE.sending, CLAIMS_CANCELLED);
    await nothingShownOrKept(s, { saved: false });
    await h.release("pass");
    assert.ok(await waitGate(NOTE.saved), `the sign-in screen says it was saved (${await gateText()})`);
    assert.equal(await h.serverNotes(s.board.id), s.mark);
    await sleep(1500);
    assert.equal((await h.serverWrites()) - s.writes, 1, "sent once, never again");
    await nothingShownOrKept(s, { saved: true });
    assert.equal(await h.sessionStatus(), 200, "Lock is client-only: the note needs no new session");
    await signInAgain(A, s.boardName);
    assert.equal(await cellShows(), s.mark);
    assert.deepEqual([await h.gate(), await h.dialog(), await h.toasts()], [null, null, ""], "after signing in: the app, with nothing left over");
    assert.equal((await h.serverWrites()) - s.writes, 1, "nothing sent again after signing in");
    assert.equal((await h.records(s.board.id)).length, 4);
  });

  test("3. Lock anyway, then a REFUSAL: the PE-3 'not saved' note, no message; ANOTHER person signing in sees nothing of it", async () => {
    const s = await start("refuse");
    await h.editHeld(s.mark);
    await lockAnyway();
    assert.equal(await gateText(), NOTE.sending);
    await h.release("refuse");
    assert.ok(await waitGate(NOTE.refused), `the sign-in screen says it was not saved (${await gateText()})`);
    await sleep(1500);
    assert.equal(await gateText(), NOTE.refused, "it stays so");
    await nothingShownOrKept(s, { saved: false });
    assert.equal((await h.serverWrites()) - s.writes, 0, "the refused save never reached the server, and nothing was sent after it");
    assert.equal(await h.serverNotes(s.board.id), OLD);
    await signInAgain(B, s.boardName);
    assert.equal(await cellShows(), OLD, "the other person sees the server's value");
    assert.deepEqual([await h.gate(), await h.dialog(), await h.toasts()], [null, null, ""], "no note, question or message for the other person");
    assert.notEqual(await h.chip(), "error", "nothing waits for Retry");
    assert.equal((await h.pageText()).includes(s.mark), false, "the first person's typed value is nowhere in the other person's page");
    assert.deepEqual((await h.storage(s.mark)).hits, [], "nor in this browser's storage");
    assert.equal((await h.serverWrites()) - s.writes, 0, "nothing was sent for it after the other person signed in");
    assert.equal(await h.serverNotes(s.board.id), OLD);
    assert.equal((await h.records(s.board.id)).length, 4);
  });

  test("4. Lock anyway, then the ANSWER IS LOST: the PE-3 'couldn't confirm' note (never 'not saved'); not sent again; another person gets no note", async () => {
    const s = await start("lost");
    await h.editHeld(s.mark);
    await lockAnyway();
    await h.release("lost");
    assert.ok(await waitGate(NOTE.unconfirmed), `the sign-in screen says it couldn't be confirmed (${await gateText()})`);
    assert.doesNotMatch(await gateText(), /discarded, not saved|when you locked was saved/, "an unanswered save is called neither 'not saved' nor 'saved'");
    await sleep(4000); // time for an automatic retry, if one were made behind the sign-in screen
    assert.equal(await gateText(), NOTE.unconfirmed, "it stays so");
    assert.equal((await h.serverWrites()) - s.writes, 1, "sent once: no automatic retry behind the sign-in screen");
    await nothingShownOrKept(s, { saved: false });
    await signInAgain(B, s.boardName);
    assert.deepEqual([await h.gate(), await h.dialog(), await h.toasts()], [null, null, ""], "no note, question or message for the other person");
    assert.notEqual(await h.chip(), "unconfirmed");
    assert.equal(await cellShows(), await h.serverNotes(s.board.id), "the other person sees what the server holds (here it had saved it)");
    assert.equal((await h.serverWrites()) - s.writes, 1, "nothing was sent again after the other person signed in");
    assert.equal((await h.records(s.board.id)).length, 4);
  });

  test("5. Lock anyway, then a CONFLICT (the server's version wins): 'can't tell', never 'was saved'", async () => {
    const s = await start("conflict");
    await h.editHeld(s.mark);
    await lockAnyway();
    await h.release("conflict");
    assert.ok(await waitGate(NOTE.unknown), `the sign-in screen says it can't tell (${await gateText()})`);
    await sleep(1500);
    assert.equal(await gateText(), NOTE.unknown, "it stays so");
    await nothingShownOrKept(s, { saved: false });
    assert.equal((await h.serverWrites()) - s.writes, 0);
    assert.equal(await h.serverNotes(s.board.id), OLD);
  });

  test("6. a record being CREATED when Lock is chosen, its answer lost: created once, never twice (also after signing in again)", async () => {
    const s = await start("create");
    const id = await b.evaluate(`(() => { const tr = document.querySelector('tr:has([aria-label="Item: R-1"])'); return tr?.dataset.id || tr?.querySelector("[data-id]")?.dataset.id || null; })()`);
    assert.ok(id, "R-1's row is known");
    await h.clickAction("duplicate-record", { id });
    assert.ok(await b.waitFor("window.__lif.held >= 1", 5000), "the new record's save is on its way (held)");
    const asked = await lockAnyway();
    assert.equal(asked.title, "Lock while a change is being saved?");
    assert.equal(await gateText(), NOTE.sending);
    await h.release("lost");
    assert.ok(await waitGate(NOTE.unconfirmed), `the sign-in screen says it couldn't be confirmed (${await gateText()})`);
    await sleep(4000);
    assert.equal(await h.serverCreates(s.board.id), 1, "one create reached the server (the test's own rows went through …/records/batch)");
    assert.equal((await h.records(s.board.id)).length, 5, "created once");
    await signInAgain(A, s.boardName);
    await sleep(1500);
    assert.deepEqual([await h.gate(), await h.dialog()], [null, null]);
    assert.equal((await h.records(s.board.id)).length, 5, "still once after signing in again");
    assert.equal(await h.serverCreates(s.board.id), 1, "no create was sent again");
  });

  test("7. Sign out with a save on its way: the confirm says the outcome can't be known; Cancel stays; going ahead keeps nothing", async () => {
    const s = await start("signout");
    await h.editHeld(s.mark);
    await h.clickAction("request-logout");
    assert.ok(await b.waitFor("!!document.querySelector('#overlay-root .confirm-modal')", 5000), "the sign-out confirm shows");
    const asked = await h.dialog();
    assert.equal(asked.title, "Sign out of Jarc?");
    assert.match(asked.text, /A change is still being sent to the server\. Signing out doesn't cancel it, and this page closes before the answer arrives: it may or may not be saved, and JARC can't tell you which\./);
    assert.match(asked.text, /To be sure, choose Cancel and wait until the save status says Saved; otherwise check the board after signing in again\./);
    assert.doesNotMatch(asked.text, CLAIMS_CANCELLED);
    assert.doesNotMatch(asked.text, /it is not saved|wasn't saved|discarded|is lost|will be lost/, "an unknown outcome is never called 'not saved' or lost");
    assert.equal(asked.text.includes(s.mark), false);
    assert.deepEqual([asked.confirm, asked.cancel], ["Sign out anyway", true]);
    await h.cancelDialog();
    assert.ok(await b.waitFor("!document.querySelector('#overlay-root .confirm-modal')", 3000));
    assert.equal(await h.gate(), null, "still signed in after Cancel");
    assert.equal(await h.sessionStatus(), 200);
    // Going ahead: the page leaves (Microsoft's sign-out address) with the save still held.
    await h.clickAction("request-logout");
    assert.ok(await b.waitFor("!!document.querySelector('#overlay-root .confirm-modal')", 5000));
    await h.confirmDialog().catch(() => {});
    await sleep(2500);
    await b.open(`${base}/api/v1/health`, { width: 1440 });
    assert.equal(await h.sessionStatus(), 401, "signed out on the server");
    assert.deepEqual((await h.storage(s.mark)).hits, [], "the typed value is nowhere in this browser's storage after Sign out");
    await signInAgain(B, s.boardName);
    assert.deepEqual([await h.gate(), await h.dialog(), await h.toasts()], [null, null, ""]);
    const held = await h.serverNotes(s.board.id);
    assert.ok([OLD, s.mark].includes(held), "the server holds the old or the typed value");
    assert.equal(await cellShows(), held, "the next person sees what the server holds, nothing else");
    assert.ok((await h.serverWrites()) - s.writes <= 1, "sent at most once");
    assert.equal((await h.records(s.board.id)).length, 4);
  });

  // Two changes on their way at the Lock (the REAL model decides how they are sent): however they end, the screen never says
  // "was saved" unless every one of them was.
  test("9a. two saves on their way: the first ACCEPTED, the second REFUSED → never 'was saved'; the accepted one is saved once", async () => {
    const s = await start("two-pass-refuse"), second = `${s.mark}-second`;
    await h.editHeld(s.mark, "R-2");
    await h.editHeld(second, "R-1");
    await lockAnyway();
    assert.equal(await gateText(), NOTE.sending);
    await h.release(["pass", "refuse"]);
    assert.ok(await b.waitFor(`document.querySelector("main.entra-login .entra-text")?.textContent !== ${JSON.stringify(NOTE.sending)}`, 10000), "the sign-in screen says what happened");
    await sleep(2500);
    const text = await gateText();
    assert.notEqual(text, NOTE.saved, "never 'was saved'");
    assert.equal(text, NOTE.refused, "a refused change is said to be not saved");
    assert.deepEqual([await h.serverNotes(s.board.id, "R-2"), await h.serverNotes(s.board.id, "R-1")], [s.mark, OLD]);
    assert.equal((await h.serverWrites()) - s.writes, 1, "one write reached the server, once");
    assert.deepEqual([(await h.pageText()).includes(second), await h.toasts(), await h.dialog()], [false, "", null], "nothing typed, no message, no dialog behind the sign-in screen");
    assert.deepEqual((await h.storage(second)).hits, [], "the refused value is nowhere in this browser's storage");
  });

  test("9b. two saves on their way: the first REFUSED (the second is then never sent) → never 'was saved'; nothing reaches the server", async () => {
    const s = await start("two-refuse"), second = `${s.mark}-second`;
    await h.editHeld(s.mark, "R-2");
    await h.editHeld(second, "R-1");
    await lockAnyway();
    await h.release(["refuse", "pass"]);
    assert.ok(await b.waitFor(`document.querySelector("main.entra-login .entra-text")?.textContent !== ${JSON.stringify(NOTE.sending)}`, 10000), "the sign-in screen says what happened");
    await sleep(4000); // time for the second one to be sent by itself, if it were
    const text = await gateText();
    assert.notEqual(text, NOTE.saved, "never 'was saved'");
    assert.equal(text, NOTE.refused, "a refused change is said to be not saved");
    assert.deepEqual([await h.serverNotes(s.board.id, "R-2"), await h.serverNotes(s.board.id, "R-1")], [OLD, OLD]);
    assert.equal((await h.serverWrites()) - s.writes, 0, "nothing reached the server: the second change wasn't sent behind the sign-in screen");
    assert.deepEqual([(await h.pageText()).includes(s.mark), await h.toasts(), await h.dialog()], [false, "", null]);
    assert.deepEqual([(await h.storage(s.mark)).hits, (await h.storage(second)).hits], [[], []]);
    await signInAgain(B, s.boardName);
    assert.deepEqual([await h.gate(), await h.dialog(), await h.toasts()], [null, null, ""], "nothing left over for the next person");
    assert.equal((await h.serverWrites()) - s.writes, 0, "nor sent after the next sign-in");
  });

  // Mandatory locks. With Microsoft sign-in the SERVER ends a session (idle or absolute expiry, access removed); the page learns
  // it from the next answer (401) and shows that screen at once. Each part ends every session, then signs in anew.
  const endSessions = () => fetch(`${base}/__test/config`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ expireSessions: true }) });
  // "At once": the page can only learn it from an answer, so the clock starts when the held save is released (its answer is the
  // 401). Nothing is clicked in between; the screen must be there within 5 seconds (in practice well under one).
  const expiredAtOnce = async (s, what) => {
    const released = Date.now();
    await h.release("pass"); // the save reaches the server, which refuses the ended session (401)
    assert.ok(await b.waitFor("document.querySelector('main.entra-login')?.dataset.state === 'expired'", 20000), `${what}: the session-expired screen shows`);
    const took = Date.now() - released;
    console.log(`LIF expired screen after ${took} ms (${what})`);
    assert.ok(took < 5000, `${what}: the session-expired screen shows at once, with nothing asked (took ${took} ms)`);
    const gate = await h.gate();
    assert.doesNotMatch(gate.text, ANY_NOTE, `${what}: that screen has only its own text`);
    assert.equal(await h.dialog(), null, `${what}: nothing is asked`);
    assert.equal(await h.toasts(), "", `${what}: no message`);
    assert.equal((await h.pageText()).includes(s.mark), false, `${what}: the typed value isn't on that screen`);
    await sleep(1500);
    assert.deepEqual(await h.gate(), gate, `${what}: it stays so`);
    assert.deepEqual((await h.storage(s.mark)).hits, [], `${what}: nothing of it is stored`);
  };

  test("8a. a session that ends with a save on its way and NOTHING asked: locked at once, no question", async () => {
    const s = await start("expiry-plain");
    await h.editHeld(s.mark);
    await endSessions();
    await expiredAtOnce(s, "no question open");
  });

  test("8b. a session that ends while the NEW warning is open: locked at once, the warning never delays it", async () => {
    const s = await start("expiry-warning");
    await h.editHeld(s.mark);
    await h.clickAction("lock-session");
    assert.ok(await b.waitFor("!!document.querySelector('#overlay-root .confirm-modal')", 5000), "the Lock warning is open");
    assert.equal((await h.dialog()).title, "Lock while a change is being saved?");
    await endSessions();
    await expiredAtOnce(s, "warning open");
  });

  test("8c. a session that ends after 'Lock anyway': the session-expired screen replaces the Lock screen and its note", async () => {
    const s = await start("expiry-locked");
    await h.editHeld(s.mark);
    await lockAnyway();
    assert.equal(await gateText(), NOTE.sending);
    await endSessions();
    await expiredAtOnce(s, "locked with the note");
    // Signing in again afterwards: the server never saved it (401), and nothing is sent again.
    await signInAgain(A, s.boardName);
    assert.equal(await h.serverNotes(s.board.id), OLD);
    assert.equal(await cellShows(), OLD);
    assert.deepEqual([await h.gate(), await h.dialog(), await h.toasts()], [null, null, ""]);
  });
});
