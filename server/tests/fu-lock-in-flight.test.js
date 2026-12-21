// FU-LOCK-IN-FLIGHT, controller and view (no server, no browser): AppController with AppView in a vm context, a stand-in model.
// Synthetic values only.
//
// "Locking while an edit is being sent gives no warning; if that save fails, the edit can be lost."
//   - a manual Lock or Sign out (Microsoft sign-in) asks first while a change's first save, or a dialog's save, is on its way;
//   - the wording never says the save is cancelled or lost: accepted = saved, refused = not saved, no answer = may or may not be;
//   - after "Lock anyway" the sign-in screen says what is known (still being sent / saved / can't tell), and a refused or
//     unanswered save keeps the PE-3 wording; the mandatory screens (expired, denied, pending) never carry any of it;
//   - an answer that arrives behind the sign-in screen is never told in a message there (it can quote what was typed).
// The browser side is fu-lock-in-flight-browser.test.js.
const { test, describe } = require("node:test");
const strict = require("node:assert/strict");
const fs = require("fs"), path = require("path"), vm = require("vm");

const ASSETS = path.resolve(__dirname, "..", "..", "site", "assets");
const load = () => {
  const window = { location: { search: "", origin: "http://jarc.invalid" }, localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} }, dispatchEvent() {}, addEventListener() {} };
  const context = vm.createContext({
    window, console, Intl, Date, URL, URLSearchParams, AbortController, encodeURIComponent, JSON, Map, Set, setTimeout, clearTimeout, structuredClone, crypto: globalThis.crypto, navigator: { onLine: true },
    document: { documentElement: { dataset: {}, style: { setProperty() {} } }, querySelector: () => null, querySelectorAll: () => [], body: { classList: { add() {}, remove() {}, toggle() {}, contains: () => false } } },
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } }
  });
  context.window = Object.assign(context, window);
  for (const file of ["ColumnTypes.js", "IconLibrary.js", "AppView.js", "ResourceApiAdapter.js", "StorageService.js", "BoardModel.js"]) vm.runInContext(fs.readFileSync(path.join(ASSETS, file), "utf8"), context, { filename: file });
  const source = fs.readFileSync(path.join(ASSETS, "AppController.js"), "utf8"), bootstrap = 'try { new AppController(document.querySelector("#app")); }';
  strict.ok(source.includes(bootstrap));
  vm.runInContext(`${source.slice(0, source.indexOf(bootstrap))}\nglobalThis.AppController = AppController;`, context, { filename: "AppController.js" });
  return context;
};
const ctx = load();
// A signed-in controller (Microsoft sign-in unless entra: null) over a stand-in model. update() is counted, not drawn.
const controller = ({ entra = {}, model = {} } = {}) => {
  const c = Object.create(ctx.AppController.prototype);
  const view = new ctx.AppView({ innerHTML: "" });
  view.toast = (text) => { c.toasts.push(text); return null; }; view.play = () => {};
  // In the page Appearance.js (loaded before AppController.js) gives the view its neutral pre-sign-in appearance, so the sign-in
  // screen never reads the model's settings. Not loaded here (it needs the page's DOM): its method is stood in for.
  view.applyNeutralAppearance = () => {};
  Object.assign(c, { view, toasts: [], updates: 0, ready: true, busy: false, auth: { authenticated: true, lock() { this.authenticated = false; } }, entraGate: null, entra,
    root: { querySelector: () => null, querySelectorAll: () => [] },
    model: { saveState: "saved", failure: null, pendingData: 0, pendingSaves: 0, rollbacks: 0, lastSave: Promise.resolve(true), storage: { adapter: { mode: "resource" }, stopChecks() {} }, pendingSummary: () => null, pendingMark: () => null, idOf: (x) => x, ...model } });
  c.update = () => { c.updates += 1; };
  return c;
};
// A save on its way: the model counts it and lastSave settles when the test says so.
const inFlight = (c) => { let settle; c.model.pendingData = 1; c.model.saveState = "saving"; c.model.lastSave = new Promise((r) => { settle = r; }); return (ok) => { c.model.pendingData = 0; c.model.saveState = c.model.failure ? "error" : "saved"; settle(ok); }; };
const tick = () => new Promise((r) => setTimeout(r, 20));
const gateText = (c, state = c.entraGate || "signed-out") => { c.view.renderEntraGate(state, c.model, { saving: c.lockSavingState() }); return /<p class="entra-text">([^<]*)<\/p>/.exec(c.view.root.innerHTML)[1].replace(/&#39;/g, "'").replace(/&amp;/g, "&"); };
const CLAIMS_CANCELLED = /\b(is|was|were|been|be|gets?|got) cancell?ed\b|\bcancels (it|the|your)\b|\bwill cancel\b/i;
const BASE = "Use your Microsoft 365 work account to open your workspaces.";

describe("FU-LOCK-IN-FLIGHT: the Lock / Sign out warning while a save is on its way", () => {
  test("nothing on its way: no warning (unchanged)", () => {
    const c = controller();
    strict.equal(c.pendingWork().saving, false);
    strict.equal(c.pendingWarning("lock"), null);
    strict.equal(c.pendingWarning("sign out"), null);
  });

  test("a first save on its way: Lock asks, and says accepted = saved, refused = not saved, no answer = unknown; never 'cancelled'", () => {
    const c = controller(); inFlight(c);
    const work = c.pendingWork();
    strict.equal(work.saving, true); strict.equal(work.any, true); strict.equal(work.failed, false); strict.equal(work.sending, false);
    const w = c.pendingWarning("lock");
    strict.equal(w.title, "Lock while a change is being saved?");
    strict.match(w.text, /A change is still being sent to the server\. Locking doesn't cancel it: if the server accepts it, it is saved\./);
    strict.match(w.text, /If the server refuses it, it is not saved and can't be retried after you lock; if no answer comes back, it may or may not have been saved\./);
    strict.match(w.text, /choose Cancel and wait until the save status says Saved/);
    strict.doesNotMatch(w.text, CLAIMS_CANCELLED);
    strict.doesNotMatch(w.text, /discarded|is lost|will be lost/, "a save on its way is never called lost before its answer");
    strict.equal(w.extras.length, 0, "no Retry now: nothing waits for a retry");
  });

  test("Sign out with a save on its way: the confirm says the outcome can't be known from this page", () => {
    const c = controller(); inFlight(c);
    const w = c.pendingWarning("sign out");
    strict.equal(w.title, "Sign out of Jarc?");
    strict.match(w.text, /Signing out doesn't cancel it, and this page closes before the answer arrives: it may or may not be saved, and JARC can't tell you which\./);
    strict.match(w.text, /check the board after signing in again/);
    strict.doesNotMatch(w.text, CLAIMS_CANCELLED);
    strict.doesNotMatch(w.text, /it is not saved|wasn't saved/, "an unknown outcome is never called 'not saved'");
  });

  test("a dialog's save running (busy) counts as a save on its way", () => {
    const c = controller(); c.busy = true;
    strict.equal(c.pendingWork().saving, true);
    strict.equal(c.pendingWarning("lock").title, "Lock while a change is being saved?");
  });

  test("a per-person save only (nothing shared is being sent): no warning", () => {
    const c = controller(); c.model.pendingSaves = 1; c.model.saveState = "saving"; // pendingData stays 0
    strict.equal(c.pendingWarning("lock"), null);
  });

  test("the temporary sign-in (no reload: the answer stays in the page) asks nothing, as before", () => {
    const c = controller({ entra: null }); inFlight(c);
    strict.equal(c.pendingWork().saving, false);
    strict.equal(c.pendingWarning("lock"), null);
  });

  test("a Retry already on its way keeps its own PE-3 sentence (not said twice)", () => {
    const c = controller(); inFlight(c); c.retrySending = Promise.resolve(true);
    const w = c.pendingWarning("lock");
    strict.equal(c.pendingWork().saving, false);
    strict.match(w.text, /A retry of a change is on its way to the server\. Locking doesn't cancel it/);
    strict.doesNotMatch(w.text, /A change is still being sent/);
  });

  test("a failed change waiting AND a newer save on its way: both are said; Retry now stays", () => {
    const c = controller(); inFlight(c); c.model.failure = { code: "VALIDATION_ERROR", unconfirmed: false };
    const w = c.pendingWarning("lock");
    strict.match(w.text, /A change couldn't be saved yet, and it is kept only in this page\./);
    strict.match(w.text, /A change is still being sent to the server\./);
    strict.equal(w.extras.some((x) => x.label === "Retry now"), true);
  });
});

describe("FU-LOCK-IN-FLIGHT: what the sign-in screen says after 'Lock anyway'", () => {
  const lock = (c) => { c.noteLockSaving(); c.auth.lock(); };

  test("no save on its way at the lock: nothing is noted and the screen has only its usual text", () => {
    const c = controller(); lock(c);
    strict.equal(c.lockSaving, null);
    strict.equal(c.lockSavingState(), "");
    strict.equal(gateText(c), BASE);
  });

  test("still on its way → 'still being sent'; accepted → 'was saved' (the screen is drawn again by itself)", async () => {
    const c = controller(), settle = inFlight(c); lock(c);
    strict.equal(c.lockSavingState(), "sending");
    strict.equal(gateText(c), `${BASE} A change was still being sent when you locked, and locking didn't cancel it. This screen will say whether it was saved once the server answers.`);
    strict.doesNotMatch(gateText(c), CLAIMS_CANCELLED);
    settle(true); await tick();
    strict.equal(c.lockSavingState(), "saved");
    strict.equal(gateText(c), `${BASE} The change that was still being sent when you locked was saved.`);
    strict.ok(c.updates >= 1, "the sign-in screen was drawn again when the answer arrived");
  });

  test("refused → the PE-3 'not saved' sentence; never 'may or may not'", async () => {
    const c = controller(), settle = inFlight(c); lock(c);
    c.model.failure = { code: "VALIDATION_ERROR", unconfirmed: false }; c.model.rollbacks += 1; settle(false); await tick();
    strict.equal(gateText(c), `${BASE} A change you made couldn't be saved and will be lost when you sign in: it is discarded, not saved.`);
    strict.doesNotMatch(gateText(c), /may or may not|was saved\.$/);
  });

  test("no answer → the PE-3 'couldn't confirm' sentence; never 'not saved'", async () => {
    const c = controller(), settle = inFlight(c); lock(c);
    c.model.failure = { code: "NETWORK_ERROR", unconfirmed: true }; c.model.storage.unconfirmed = { op: "updateRecord" }; c.model.rollbacks += 1; settle(false); await tick();
    strict.equal(gateText(c), `${BASE} JARC couldn't confirm whether a change you made was saved. It will be lost from this page when you sign in: check the board before making it again.`);
    strict.doesNotMatch(gateText(c), /not saved/);
  });

  test("ended without a failure the page still holds (a conflict, a rollback): 'can't tell', never 'was saved'", async () => {
    const c = controller(), settle = inFlight(c); lock(c);
    c.model.rollbacks += 1; settle(false); await tick(); // the server's version won: nothing waits for Retry
    strict.equal(c.lockSavingState(), "unknown");
    strict.equal(gateText(c), `${BASE} JARC can't tell from this screen whether the change that was still being sent when you locked was saved: check the board after you sign in.`);
    // An earlier save refused while a later one is accepted is not "saved" either.
    const d = controller(), settleD = inFlight(d); lock(d);
    d.model.rollbacks += 1; settleD(true); await tick();
    strict.equal(d.lockSavingState(), "unknown");
  });

  test("a dialog's save (busy) or a change already waiting at the lock is never called 'saved'", async () => {
    const c = controller(), settle = inFlight(c); c.busy = true; lock(c);
    settle(true); await tick();
    strict.equal(c.lockSavingState(), "sending", "the dialog's work hasn't ended");
    c.busy = false;
    strict.equal(c.lockSavingState(), "unknown");
    const d = controller(), settleD = inFlight(d); d.model.failure = { code: "VALIDATION_ERROR" }; lock(d);
    d.model.failure = null; settleD(true); await tick();
    strict.equal(d.lockSavingState(), "unknown");
  });

  test("mandatory screens (expired, denied, pending) never carry the note, whatever was on its way", async () => {
    const c = controller(), settle = inFlight(c); lock(c);
    for (const state of ["expired", "denied", "pending"]) {
      c.entraGate = state;
      strict.equal(c.lockSavingState(), "", state);
      strict.doesNotMatch(gateText(c, state), /still being sent|was saved\.|can't tell/, state);
    }
    // Even if a state were passed, only the Lock screen shows it.
    c.view.renderEntraGate("expired", c.model, { saving: "saved" });
    strict.doesNotMatch(c.view.root.innerHTML, /still being sent|was saved\./);
    settle(true); await tick();
    c.entraGate = "expired"; const before = c.updates; c.redrawLockNote();
    strict.equal(c.updates, before, "a mandatory screen is never drawn again for the note");
  });

  test("a mandatory screen shown after the Lock (the session ended, access removed) drops the note for good; its own text only", async () => {
    for (const state of ["expired", "denied", "pending", "error"]) {
      const c = controller(), settle = inFlight(c); lock(c);
      Object.assign(c, { stopBackground() {}, applyNav() {}, clearModuleReturn() {} });
      strict.equal(c.lockSavingState(), "sending");
      c.showEntraGate(state); // as jarc-session-expired / jarc-access-denied / jarc-account-pending do: at once, nothing asked
      strict.equal(c.entraGate, state);
      strict.equal(c.lockSaving, null, state);
      strict.doesNotMatch(c.view.root.innerHTML, /still being sent|was saved\.|can't tell/, state);
      settle(true); await tick();
      strict.equal(c.updates, 0, `${state}: the answer draws nothing`);
      c.entraGate = null; // even if that screen went away without a reload, nothing is said about the save any more
      strict.equal(c.lockSavingState(), "");
    }
  });

  test("the Lock screen shown again (a sign-in pop-up closed) keeps the note", async () => {
    const c = controller(), settle = inFlight(c); lock(c);
    Object.assign(c, { stopBackground() {}, applyNav() {}, clearModuleReturn() {} });
    c.showEntraGate("signed-out");
    strict.match(c.view.root.innerHTML, /A change was still being sent when you locked/);
    settle(true); await tick();
    strict.equal(c.lockSavingState(), "saved");
    strict.equal(c.updates, 1);
  });

  test("the screen is drawn again only when what it says changes", async () => {
    const c = controller(), settle = inFlight(c); lock(c);
    c.redrawLockNote(); c.redrawLockNote(); c.redrawLockNote(); // other saves' events while it is still on its way
    strict.equal(c.updates, 1);
    settle(true); await tick();
    strict.equal(c.updates, 2);
    c.redrawLockNote();
    strict.equal(c.updates, 2);
  });

  test("the temporary sign-in and a signed-in page never note anything", () => {
    const dev = controller({ entra: null }); inFlight(dev); lock(dev);
    strict.equal(dev.lockSaving, null);
    const c = controller(); inFlight(c); c.noteLockSaving(); // noted, but still signed in (not locked)
    strict.equal(c.lockSavingState(), "");
    const before = c.updates; c.redrawLockNote();
    strict.equal(c.updates, before);
  });

  test("a sign-in that is starting (busy button) isn't drawn over", async () => {
    const c = controller(), settle = inFlight(c); lock(c);
    c.root.querySelector = (s) => (s === ".entra-button[disabled]" ? {} : null);
    settle(true); await tick();
    strict.equal(c.updates, 0);
  });
});

describe("FU-LOCK-IN-FLIGHT: an answer that arrives behind the sign-in screen", () => {
  const rolled = (c) => { c.keepUnsavedCreates = () => 0; c.keepEdits = () => [{ id: "b1|r1|note", conflict: false }]; c.keptEditsMessage = () => "Your earlier change to Note on Synthetic R-1 (“Typed-1”) wasn't saved."; c.model.refusedChange = null; c.onRollback({ code: "VALIDATION_ERROR", keptEdits: [] }); };

  test("signed in: the failure is told in a message (unchanged)", () => {
    const c = controller(); rolled(c);
    strict.equal(c.toasts.length, 1);
    strict.match(c.toasts[0], /Typed-1/);
  });

  test("locked (or signed out, or the session ended): no message, so nothing typed is quoted on the sign-in screen; the screen is still drawn again", () => {
    const c = controller(); c.auth.lock(); rolled(c);
    strict.equal(c.toasts.length, 0);
    strict.equal(c.updates, 1);
    const e = controller(); e.entraGate = "expired"; rolled(e);
    strict.equal(e.toasts.length, 0);
  });

  test("the temporary sign-in (its page isn't reloaded by signing in): the failure is told in a message, exactly as before", () => {
    const dev = controller({ entra: null }); dev.auth.lock(); rolled(dev);
    strict.equal(dev.toasts.length, 1);
    strict.match(dev.toasts[0], /Typed-1/);
  });

  test("a controller with no sign-in at all (as other tests build it) still tells the failure", () => {
    const c = controller({ entra: null }); delete c.auth; rolled(c);
    strict.equal(c.toasts.length, 1);
  });

  // A column change, or (Connect on) a move, that the server refused: the attempt is dropped (nothing waits for Retry) and, signed
  // in, a dialog or a message says why. Behind Microsoft's sign-in screen: neither, and the Lock screen says "refused: not saved".
  const refusals = {
    "a column change the server refused": (c) => c.onRollback({ code: "CONVERSION_REFUSED", columnKey: "note", details: null }),
    "a move the server refused (Connect on)": (c) => { c.model.serverMoves = true; c.moveRefusalMessage = () => "Synthetic move refusal."; c.onRollback({ code: "FORBIDDEN", op: "moveRecord" }); }
  };
  const wired = (c) => { c.dialogs = []; c.discarded = 0; c.view.showConversionRefused = (info) => c.dialogs.push(info); c.model.discardFailedSave = () => { c.discarded += 1; c.model.failure = null; }; c.saveFeedback = () => {}; c.keepUnsavedCreates = () => 0; c.keepEdits = () => []; return c; };
  for (const [name, refuse] of Object.entries(refusals)) {
    test(`${name}, signed in: told as before (a dialog or a message)`, () => {
      const c = wired(controller()); refuse(c);
      strict.equal(c.dialogs.length + c.toasts.length, 1);
      strict.equal(c.discarded, 1);
    });

    test(`${name}, behind the Lock screen: no dialog, no message; the screen says it was refused and not saved, never 'saved' or 'can't tell'`, async () => {
      const c = wired(controller()), settle = inFlight(c); c.noteLockSaving(); c.auth.lock();
      c.model.rollbacks += 1; refuse(c); settle(false); await tick();
      strict.deepEqual([c.dialogs.length, c.toasts.length, c.discarded], [0, 0, 1]);
      strict.equal(c.lockSavingState(), "refused");
      strict.equal(gateText(c), `${BASE} The server refused a change that was still being sent when you locked: it was not saved.`);
      strict.ok(c.updates >= 1, "the sign-in screen was drawn again");
      // Another save of the same moment accepted afterwards doesn't turn it into "saved".
      c.lockSaving.ok = true;
      strict.equal(c.lockSavingState(), "refused");
    });

    test(`${name}, behind a mandatory screen: nothing is said at all`, () => {
      const c = wired(controller()); c.entraGate = "expired"; refuse(c);
      strict.deepEqual([c.dialogs.length, c.toasts.length], [0, 0]);
      strict.equal(c.lockSavingState(), "");
      strict.doesNotMatch(gateText(c, "expired"), /refused|not saved/);
    });

    test(`${name}, temporary sign-in locked: told as before`, () => {
      const c = wired(controller({ entra: null })); c.auth.lock(); refuse(c);
      strict.equal(c.dialogs.length + c.toasts.length, 1);
    });
  }
});
