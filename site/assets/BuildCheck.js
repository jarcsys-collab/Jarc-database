// Tells a page that is running a different JARC than the server's that it should be reloaded, with a Reload button.
// The app is a single page: a tab opened before a deploy (or brought back from the browser's back/forward cache, a restored
// session or sleep) keeps running the scripts and stylesheets it loaded, however long it stays open. After the Add Column fix
// such a tab still showed the old layout (no "+" after Record ID) although production had the fix.
//
// Version: with Microsoft sign-in the server computes one opaque application version at start-up from the content hashes of
// every script and stylesheet it serves (server/src/app.js appShell) and names each file with its own hash (assets/X.js?v=…).
// The page carries the version in <meta name="jarc-version">; every API response repeats it (X-JARC-Version, read by
// StorageService.js after each request) and GET /api/v1/version returns it (no sign-in, no database).
// Checks (lightweight and bounded; no polling loop): every API response the app makes anyway; one small request when the tab
// becomes visible again (at most once a minute, at once after a long absence such as sleep), when it is restored from the
// back/forward cache, when the browser comes back online and when live updates reconnect (a deploy restarts the server).
// A failed check never shows anything: it is retried a few times with growing gaps (30 s, 1, 2, 4, 8, 15 min), then waits for
// the next event. Any differing version counts (a rollback too), never "newer"; a server without versions (a release
// before this one, e.g. after a rollback) answers /api/v1/version with JSON 404 and counts as different.
// Nothing is ever reloaded automatically. Reload first asks whether unsaved work would be lost (the app tells which:
// AppController.unsavedWork) and can be cancelled. A save still running is never cut off: Reload waits until it has finished
// (Cancel stops waiting), and a save that failed blocks Reload until it is retried or undone. "Later" hides the notice for
// that version in every tab of this browser (localStorage; sessionStorage if that's unavailable) and in open tabs at once.
// Reloading keeps saved views and filters (they are stored on the server / in the person's state, not in the page).
// Local (browser storage) mode has no version, so nothing happens there.
(function () {
  "use strict";
  const HEX = /^[0-9a-f]{6,64}$/;
  const mine = document.querySelector('meta[name="jarc-version"]')?.getAttribute("content") || "";
  const own = HEX.test(mine) ? mine : null;
  const MIN_GAP = 60 * 1000, SLEEP_GAP = 5 * 60 * 1000, RETRY_BASE = 30 * 1000, RETRY_MAX = 15 * 60 * 1000, RETRY_LIMIT = 6;
  const KEY = "jarc-update-dismissed", UNVERSIONED = "unversioned";
  let latest = null, bar = null, busy = false, lastCheck = 0, lastSeen = Date.now(), failures = 0, retryTimer = null, retryAt = 0, checks = 0;
  let unsavedCheck = null, waitTimer = null;
  const WAIT_POLL = 300, WAIT_MAX = 2 * 60 * 1000;

  const stores = () => { const out = []; for (const name of ["localStorage", "sessionStorage"]) { try { if (window[name]) out.push(window[name]); } catch { /* blocked */ } } return out; };
  const remembered = (v) => stores().some((s) => { try { return s.getItem(KEY) === v; } catch { return false; } });
  const remember = (v) => { for (const s of stores()) { try { s.setItem(KEY, v); return; } catch { /* try the next */ } } };
  // What a reload would lose (AppController.unsavedWork): strings (warn and ask) or { text, kind: "saving" | "failed" }.
  function unsaved() {
    let items = [];
    try { items = unsavedCheck?.() || []; } catch { items = []; }
    return (Array.isArray(items) ? items : []).map((r) => (typeof r === "string" && r ? { text: r, kind: "unsaved" } : r && typeof r.text === "string" && r.text ? { text: r.text, kind: r.kind || "unsaved" } : null)).filter(Boolean);
  }
  const stopWaiting = () => { clearInterval(waitTimer); waitTimer = null; };
  // Reload only when nothing would be lost: a failed save blocks; a running save is waited for; other unsaved work asks first.
  function attemptReload(acceptWarnings = false) {
    stopWaiting();
    const items = unsaved();
    const failed = items.filter((i) => i.kind === "failed"), saving = items.filter((i) => i.kind === "saving"), other = items.filter((i) => i.kind !== "failed" && i.kind !== "saving");
    if (failed.length) return render("blocked", failed.map((i) => i.text));
    if (saving.length) {
      render("waiting", saving.map((i) => i.text));
      const started = Date.now();
      waitTimer = setInterval(() => {
        if (!bar || bar.dataset.mode !== "waiting") return stopWaiting();
        if (!unsaved().some((i) => i.kind === "saving")) return attemptReload(acceptWarnings);
        if (Date.now() - started > WAIT_MAX) { stopWaiting(); render("blocked", ["Changes are taking too long to save"]); }
      }, WAIT_POLL);
      return;
    }
    if (other.length && !acceptWarnings) return render("confirm", other.map((i) => i.text));
    window.location.reload();
  }

  const BAR = "position:fixed;left:50%;bottom:max(20px,env(safe-area-inset-bottom));transform:translateX(-50%);z-index:2147483000;display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;padding:10px 14px;border-radius:10px;background:#0f2a2b;color:#fff;font-family:inherit;font-size:13px;font-weight:500;line-height:1.35;box-shadow:0 8px 24px #0004;width:max-content;max-width:calc(100vw - 32px);box-sizing:border-box";
  const MAIN = "border:0;border-radius:8px;padding:6px 12px;background:#fff;color:#0f2a2b;font-family:inherit;font-size:13px;font-weight:600;cursor:pointer;min-height:32px";
  const QUIET = "border:0;border-radius:8px;padding:6px 8px;background:transparent;color:#fff;font-family:inherit;font-size:13px;cursor:pointer;opacity:.9;min-height:32px";
  function button(label, action, style) {
    const b = document.createElement("button");
    b.type = "button"; b.textContent = label; b.dataset.action = action; b.style.cssText = style;
    return b;
  }
  // The notice: "JARC has been updated" + Reload + Later; after Reload with unsaved work: what would be lost + Reload anyway + Cancel.
  function render(mode, reasons = []) {
    if (!bar) return;
    bar.dataset.mode = mode;
    const text = document.createElement("span");
    text.className = "build-update-text";
    const back = () => { stopWaiting(); render("notice"); bar?.querySelector('[data-action="build-reload"]')?.focus(); };
    if (mode === "confirm") {
      text.textContent = `Reload now? ${reasons.join(". ")}. These would be lost.`;
      const go = button("Reload anyway", "build-reload-confirm", MAIN), cancel = button("Cancel", "build-reload-cancel", QUIET);
      go.addEventListener("click", () => attemptReload(true)); // checks again: a save started meanwhile is still waited for
      cancel.addEventListener("click", back);
      bar.replaceChildren(text, go, cancel);
      cancel.focus();
      return;
    }
    if (mode === "waiting") {
      text.textContent = `${reasons.join(". ")}. JARC will reload when they are saved.`;
      const cancel = button("Cancel", "build-reload-cancel", QUIET);
      cancel.addEventListener("click", back);
      bar.replaceChildren(text, cancel);
      return;
    }
    if (mode === "blocked") {
      text.textContent = `Can't reload yet: ${reasons.join(". ")}. Reloading would lose it; save it again or undo it first.`;
      const ok = button("OK", "build-reload-cancel", QUIET);
      ok.addEventListener("click", back);
      bar.replaceChildren(text, ok);
      ok.focus();
      return;
    }
    text.textContent = "JARC has been updated. Reload to use the current version.";
    const reload = button("Reload", "build-reload", MAIN), later = button("Later", "build-later", QUIET);
    later.setAttribute("aria-label", "Dismiss: reload later");
    reload.addEventListener("click", () => attemptReload(false));
    later.addEventListener("click", () => { remember(bar.dataset.version); hide(); });
    bar.replaceChildren(text, reload, later);
  }
  function show(version) {
    if (!document.body) return;
    if (bar) { bar.dataset.version = version; return; } // already shown: one notice, whatever the version
    bar = document.createElement("div");
    bar.className = "build-update-notice";
    bar.setAttribute("role", "status");
    bar.setAttribute("aria-live", "polite");
    bar.dataset.version = version;
    bar.style.cssText = BAR;
    render("notice");
    document.body.appendChild(bar);
  }
  function hide() { stopWaiting(); bar?.remove(); bar = null; }
  // The server's version: the same as this page's → nothing. A notice already shown stays (during a deployment old and new
  // servers can answer in turn; it must not flicker), and reloading is harmless either way.
  function seen(version) {
    latest = version;
    if (version === own) return;
    if (!remembered(version)) show(version);
  }

  function retryLater() {
    if (retryTimer || failures > RETRY_LIMIT) return;
    const delay = Math.min(RETRY_BASE * 2 ** (failures - 1), RETRY_MAX);
    retryAt = Date.now() + delay;
    retryTimer = setTimeout(() => { retryTimer = null; retryAt = 0; check(true); }, delay);
  }
  async function check(force = false) {
    if (!own || busy || document.visibilityState === "hidden") return;
    const now = Date.now();
    if (!force && now - lastCheck < MIN_GAP) return;
    lastCheck = now; busy = true; checks += 1;
    try {
      const res = await fetch("/api/v1/version", { cache: "no-store", credentials: "same-origin", headers: { Accept: "application/json" } });
      if (res.status === 404 && /json/.test(res.headers.get("Content-Type") || "")) {
        // JARC's own JSON 404: a server without versions (a release before this one).
        const code = (await res.json().catch(() => null))?.error?.code;
        if (code !== "NOT_FOUND") throw new Error("unexpected answer");
        failures = 0; seen(UNVERSIONED); return;
      }
      if (!res.ok) throw new Error("not available");
      const version = (await res.json().catch(() => null))?.version;
      if (typeof version !== "string" || !HEX.test(version)) throw new Error("no version");
      failures = 0; clearTimeout(retryTimer); retryTimer = null; retryAt = 0;
      seen(version);
    } catch {
      failures += 1; retryLater(); // offline, deploying or a proxy page: no notice; try again later
    } finally { busy = false; }
  }
  // After every API response (StorageService.js): the version header, read only. A successful answer WITHOUT it from a
  // server that should have one means a release without versions: one check (rate-limited) confirms it.
  function observe(version, ok) {
    if (!own) return;
    if (typeof version === "string" && HEX.test(version)) { failures = 0; clearTimeout(retryTimer); retryTimer = null; retryAt = 0; seen(version); return; } // reachable again
    if (ok && (version === null || version === undefined || version === "")) check();
  }

  if (own) {
    const back = () => { const away = Date.now() - lastSeen; lastSeen = Date.now(); return away; };
    let wasHidden = false;
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "visible") { wasHidden = true; lastSeen = Date.now(); return; }
      if (!wasHidden) return; // shown for the first time (e.g. a tab opened in the background): its API responses tell
      check(back() > SLEEP_GAP); // a long absence (sleep, a weekend): at once; otherwise at most once a minute
    });
    window.addEventListener("pageshow", (event) => { if (event.persisted) { back(); check(true); } });
    window.addEventListener("online", () => { back(); check(true); });
    // "Later" in another tab of this browser: hide the same version's notice here too (not while Reload is asking/waiting).
    window.addEventListener("storage", (event) => { if (event.key === KEY && bar && bar.dataset.mode === "notice" && event.newValue === bar.dataset.version) hide(); });
  }
  window.JarcBuildCheck = Object.freeze({
    version: own,
    observe,
    check: () => check(true),
    setUnsavedCheck: (fn) => { unsavedCheck = typeof fn === "function" ? fn : null; },
    // For tests and support: flags and counts only.
    state: () => ({ own, latest, shown: Boolean(bar), mode: bar?.dataset.mode || null, failures, retryInMs: retryAt ? Math.max(0, retryAt - Date.now()) : 0, checks }),
  });
})();
