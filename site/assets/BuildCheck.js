// Tells a page that is still running an older JARC that a newer one has been deployed, with a Reload button.
// The app is a single page: a tab opened before a deploy (or brought back from the browser's back/forward cache or a restored
// session) keeps running the scripts and stylesheets it loaded, however long it stays open. After the Add Column fix such a
// tab still showed the old layout (no "+" after Record ID) although production had the fix.
// How: with Microsoft sign-in the server names every script and stylesheet with its content version (assets/X.js?v=<hash>,
// server/src/app.js versionAssets). This page's own list is compared with the list in a fresh copy of "/" (never cached)
// when the tab becomes visible again, when it is restored from the back/forward cache, and every 10 minutes while visible
// (at most once a minute). Nothing is reloaded automatically (unsaved typing must never be lost): the person chooses.
// Local (browser storage) mode has no versions, so nothing happens there.
(function () {
  "use strict";
  const VERSIONED = /(?:href|src)="\/?(assets\/[^"?#]+\?v=[0-9a-f]+)"/g;
  const list = (urls) => [...new Set(urls)].sort().join("|");
  // This page's versioned files, read once the whole page has been parsed (scripts after this one included).
  let own = null;
  const ownList = () => (own ??= list([...document.querySelectorAll("script[src], link[rel=stylesheet][href]")]
    .map((el) => (el.getAttribute("src") || el.getAttribute("href") || "").replace(/^\//, ""))
    .filter((url) => /^assets\/[^?#]+\?v=[0-9a-f]+$/.test(url))));
  const versioned = [...document.querySelectorAll("script[src]")].some((el) => /\?v=[0-9a-f]+$/.test(el.getAttribute("src") || ""));
  if (!versioned) return;
  const MIN_GAP = 60 * 1000, EVERY = 10 * 60 * 1000;
  let last = 0, shown = false, busy = false;

  function show() {
    if (shown || !document.body) return;
    shown = true;
    const bar = document.createElement("div");
    bar.className = "build-update-notice";
    bar.setAttribute("role", "status");
    bar.style.cssText = "position:fixed;left:50%;bottom:20px;transform:translateX(-50%);z-index:2147483000;display:flex;align-items:center;gap:12px;padding:10px 14px;border-radius:10px;background:#0f2a2b;color:#fff;font-family:inherit;font-size:13px;font-weight:500;line-height:1.3;box-shadow:0 8px 24px #0004;max-width:calc(100vw - 32px)";
    const text = document.createElement("span");
    text.textContent = "JARC has been updated. Reload to use the latest version.";
    const reload = document.createElement("button");
    reload.type = "button"; reload.textContent = "Reload"; reload.dataset.action = "build-reload";
    reload.style.cssText = "border:0;border-radius:8px;padding:6px 12px;background:#fff;color:#0f2a2b;font-family:inherit;font-size:13px;font-weight:600;cursor:pointer";
    reload.addEventListener("click", () => location.reload());
    const later = document.createElement("button");
    later.type = "button"; later.textContent = "Later"; later.setAttribute("aria-label", "Dismiss: reload later");
    later.style.cssText = "border:0;background:transparent;color:#fff;font-family:inherit;font-size:13px;cursor:pointer;opacity:.85";
    later.addEventListener("click", () => bar.remove());
    bar.append(text, reload, later);
    document.body.appendChild(bar);
  }

  async function check(force = false) {
    if (shown || busy || document.visibilityState !== "visible") return;
    const now = Date.now();
    if (!force && now - last < MIN_GAP) return;
    last = now; busy = true;
    try {
      const res = await fetch("/", { cache: "no-store", credentials: "same-origin", headers: { Accept: "text/html" } });
      if (!res.ok) return;
      const latest = list([...(await res.text()).matchAll(VERSIONED)].map((m) => m[1]));
      if (latest && latest !== ownList()) show();
    } catch { /* offline or deploying: try again later */ } finally { busy = false; }
  }

  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") check(); });
  window.addEventListener("pageshow", (event) => { if (event.persisted) check(true); });
  setInterval(() => check(), EVERY);
  window.JarcBuildCheck = { check: () => check(true), own: () => ownList() };
})();
