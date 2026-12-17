// Microsoft Entra ID sign-in for resource mode (Stage 12C), using MSAL Browser (authorization code flow with PKCE).
//
// Used only in resource mode (?storage=resource, or by default when the server has AUTH_MODE=entra — see
// StorageService.createAdapter) AND when the server reports AUTH_MODE=entra (GET /api/v1/auth/config).
// Local mode, the transitional /state mode and AUTH_MODE=dev keep the temporary AuthModel sign-in.
//
//   page load  → GET /api/v1/auth/session: a valid JARC session (HttpOnly cookie)? → signed in (MSAL isn't even loaded)
//   sign in    → POST /api/v1/auth/sign-in/start (a single-use nonce tied to this browser)
//              → MSAL redirect to Microsoft: scopes openid profile email only, with that nonce
//   returning  → MSAL handles the response (PKCE) → the ID token is sent ONCE to POST /api/v1/auth/session, where the
//                server verifies it (signature, issuer, audience, tenant, freshness, nonce) and sets the session cookie
//              → MSAL's cache is cleared, the original URL (e.g. ?storage=resource) restored
//   sign out   → POST /api/v1/auth/sign-out, then Microsoft's sign-out page, back to JARC's sign-in page
//
// No access token, client secret or custom API permission is involved. Tokens are never logged or kept.
class EntraAuth {
  static LIBRARY_URL = "/vendor/msal-browser.min.js";
  static RETURN_KEY = "jarc-auth-return";          // where to come back to after Microsoft (path + query)
  static SIGNED_OUT_KEY = "jarc-auth-signed-out";  // set before a Microsoft sign-out redirect
  static SCOPES = Object.freeze(["openid", "profile", "email"]);
  static AUTO_SIGN_IN_PARAM = "sso";               // ?sso=1: opened from OneJarc, start Microsoft sign-in by itself
  static AUTO_TRIED_KEY = "jarc-auth-auto-tried";  // this tab already made its automatic attempt
  static LOGIN_HINT = /^[^\s@]{1,64}@[^\s@]{1,189}$/;
  // Inside OneJarc's frame Microsoft's pages can't be shown (they refuse frames), so sign-in happens in a hidden frame or a
  // pop-up that returns here: an empty page served by JARC (server/src/app.js), registered as an extra SPA redirect URI.
  static FRAME_REDIRECT_PATH = "/auth/blank.html";

  // True when this page is shown inside another page's frame (OneJarc). A cross-origin parent can make the check throw: framed.
  static isFramed(win = window) { try { return win.self !== win.top; } catch { return true; } }

  // A prepared sign-in (prepareFrameSignIn) is used only while its nonce is clearly fresh: the server keeps it 10 minutes.
  static PREPARED_MAX_AGE_MS = 8 * 60 * 1000;

  constructor(config, adapter, { location = window.location, history = window.history, session = window.sessionStorage, framed = EntraAuth.isFramed(), now = () => Date.now() } = {}) {
    this.config = config;
    this.adapter = adapter;
    this.location = location;
    this.history = history;
    this.session = session;
    this.framed = framed;
    this.now = now;
    this.loginHint = null; // from OneJarc (?login_hint=…): kept for the pop-up if the silent sign-in needs the person
    this.prepared = null;  // { nonce, app, at }: the next in-frame sign-in, ready before the click (prepareFrameSignIn)
    this.preparing = null; // the preparation still running, if any: a click waits for it (one nonce per browser at a time)
  }

  // Inside a frame a browser opens a pop-up only straight after a click, and MSAL opens it at once when loginPopup is called. So
  // the nonce (a server request) and MSAL (a script) are fetched beforehand, while the sign-in screen shows, and the button's
  // click calls loginPopup without waiting for anything. Outside a frame, or if it fails, the click just works as before.
  // The server keeps one sign-in attempt per browser (its cookie), so there is never more than one preparation at a time.
  prepareFrameSignIn() {
    if (!this.framed) return Promise.resolve(false);
    if (this.preparing) return this.preparing;
    this.prepared = null;
    this.preparing = Promise.all([this.adapter.http.request("POST", "/auth/sign-in/start"), this.msalApp()])
      .then(([start, app]) => { this.prepared = { nonce: start.nonce, app, at: this.now() }; return true; })
      .catch(() => false)
      .finally(() => { this.preparing = null; });
    return this.preparing;
  }

  // The prepared sign-in, taken once, if it's still fresh.
  takePrepared() {
    const ready = this.prepared;
    this.prepared = null;
    return ready && this.now() - ready.at < EntraAuth.PREPARED_MAX_AGE_MS ? ready : null;
  }

  // The storage mode for a page that is the landing point of a Microsoft redirect (sign-in response at the redirect
  // URI, or the page after sign-out), which arrives without the original ?storage=resource.
  static pendingReturnMode(location = window.location, session = window.sessionStorage) {
    try {
      const target = session.getItem(EntraAuth.RETURN_KEY);
      if (!target) return null;
      const returning = EntraAuth.isRedirectResponse(location) || session.getItem(EntraAuth.SIGNED_OUT_KEY) === "1";
      return returning ? new URL(target, location.origin).searchParams.get("storage") : null;
    } catch { return null; }
  }
  static isRedirectResponse(location = window.location) { return /(^|[#&?])(code|error)=/.test(`${location.hash}${location.search}`); }

  // Loads the MSAL library from this server once (a test can provide window.msal beforehand).
  static loadLibrary(doc = document) {
    if (window.msal) return Promise.resolve(window.msal);
    return new Promise((resolve, reject) => {
      const script = doc.createElement("script");
      // The server names the library with its content version (<meta name="jarc-msal-src">, server/src/app.js appShell).
      const versioned = doc.querySelector?.('meta[name="jarc-msal-src"]')?.getAttribute("content") || "";
      script.src = /^\/vendor\/msal-browser\.min\.js\?v=[0-9a-f]{10}$/.test(versioned) ? versioned : EntraAuth.LIBRARY_URL;
      script.onload = () => (window.msal ? resolve(window.msal) : reject(new Error("Microsoft sign-in library didn't load.")));
      script.onerror = () => reject(new StorageError(StorageError.CODES.SERVICE_UNAVAILABLE, "Microsoft sign-in couldn't be loaded. Check your connection, then try again."));
      doc.head.appendChild(script);
    });
  }

  async msalApp() {
    if (this.app) return this.app;
    const msal = await EntraAuth.loadLibrary();
    this.app = new msal.PublicClientApplication({
      auth: {
        clientId: this.config.clientId,
        authority: this.config.authority,           // single tenant: https://login.microsoftonline.com/<tenant>
        redirectUri: this.config.redirectUri,
        navigateToLoginRequestUrl: false            // JARC restores the original URL itself
      },
      cache: { cacheLocation: "sessionStorage" },
      system: { loggerOptions: { piiLoggingEnabled: false, loggerCallback: () => {} } }
    });
    await this.app.initialize();
    return this.app;
  }

  // The pages JARC itself serves, the only places a sign-in may return to: the app (/ or /index.html), a direct board link and
  // the Fabric Data pages (/fabric/{inventory|sales|customerLedger}[/records/{id}] and /fabric/api, as the server serves them; plus the older
  // /fabric/invoices[/{company}/{invoiceNo}] and /fabric/sales-lines, which the page itself turns into Sales when needed).
  static FABRIC_PATH = /^\/fabric\/(?:(?:inventory|sales|customerLedger|purchaseOrders|salesOrders|receivingReport|issuance)(?:\/records\/[A-Fa-f0-9]{24})?|api|sales-lines|invoices(?:\/[^/]{1,400}\/[^/]{1,400})?)\/?$/;
  // The People directory (JARC administration): /admin/employees[/{active|all|disabled|guests}[/records/{id}]] and
  // /admin/employees/groups/{field}. Who may see it is the page's and the server's decision; this only keeps the address.
  static EMPLOYEES_PATH = /^\/admin\/employees(?:\/(?:active|all|disabled|guests)(?:\/records\/[A-Za-z0-9_-]{22})?|\/groups\/(?:department|jobTitle|officeLocation|emailDomain))?\/?$/;
  static isAppPath(pathname) { return /^\/(?:index\.html)?$/.test(pathname) || /^\/boards\/[^/]{1,200}\/?$/.test(pathname) || EntraAuth.FABRIC_PATH.test(pathname) || EntraAuth.EMPLOYEES_PATH.test(pathname); }
  // Back from Microsoft: put the original path and query (e.g. /boards/{id} or ?storage=resource) back in the address bar.
  // Only a page of this app on this origin; anything else leaves the URL as it is.
  restoreReturnUrl() {
    let target = null;
    try {
      target = this.session.getItem(EntraAuth.RETURN_KEY);
      this.session.removeItem(EntraAuth.RETURN_KEY);
      this.session.removeItem(EntraAuth.SIGNED_OUT_KEY);
    } catch { /* session storage blocked: the URL stays as it is */ }
    if (!target || !target.startsWith("/") || target.startsWith("//")) return;
    let url; try { url = new URL(target, this.location.origin); } catch { return; }
    if (url.origin === this.location.origin && EntraAuth.isAppPath(url.pathname) && `${this.location.pathname}${this.location.search}` !== `${url.pathname}${url.search}`) {
      this.history.replaceState(null, "", `${url.pathname}${url.search}`);
    }
  }
  returningFromSignOut() { try { return this.session.getItem(EntraAuth.SIGNED_OUT_KEY) === "1"; } catch { return false; } }
  rememberReturnUrl() {
    try { this.session.setItem(EntraAuth.RETURN_KEY, `${this.location.pathname}${this.location.search}`); } catch { /* best effort */ }
  }

  // Opened from OneJarc (?sso=1, optionally &login_hint=<work email>): the person is already signed in to Microsoft there,
  // so sign-in starts by itself and without the account picker. Microsoft still decides who this is; the hint only
  // suggests an account. Both parameters leave the address bar at once, so a redirect or a sign-out never brings them
  // back, and a tab makes at most one automatic attempt until a sign-in succeeds (no loop if Microsoft asks for input
  // or the person cancels). Returns { loginHint? } when sign-in should start by itself, otherwise null.
  takeAutoSignInRequest() {
    let params;
    try { params = new URLSearchParams(this.location.search); } catch { return null; }
    if (!params.has(EntraAuth.AUTO_SIGN_IN_PARAM) && !params.has("login_hint")) return null;
    const wanted = params.get(EntraAuth.AUTO_SIGN_IN_PARAM) === "1";
    const hint = (params.get("login_hint") || "").trim();
    params.delete(EntraAuth.AUTO_SIGN_IN_PARAM);
    params.delete("login_hint");
    const query = params.toString();
    this.history.replaceState(null, "", `${this.location.pathname}${query ? `?${query}` : ""}${this.location.hash || ""}`);
    if (!wanted) return null;
    try {
      if (this.session.getItem(EntraAuth.AUTO_TRIED_KEY) === "1") return null;
      this.session.setItem(EntraAuth.AUTO_TRIED_KEY, "1");
    } catch { return null; } // no session storage: can't guarantee a single attempt, so don't start one
    return EntraAuth.LOGIN_HINT.test(hint) ? { loginHint: hint } : {};
  }

  // Microsoft's sign-in page (organizational accounts of the configured tenant only), with a server-issued nonce.
  // "Sign in with Microsoft" lets the person pick an account; an automatic sign-in from OneJarc doesn't ask.
  // Inside OneJarc's frame see signInInFrame: it returns { outcome } instead of leaving the page. A click there uses the prepared
  // sign-in when there is a fresh one, so nothing is awaited before the pop-up opens (not async for that reason).
  // A click while the preparation is still running waits for it rather than asking for a second nonce (the later server answer
  // would replace the first attempt's cookie); only then may a strict browser block the pop-up, and the screen says so.
  signIn({ auto = false, loginHint } = {}) {
    if (this.framed && !auto) {
      const ready = this.takePrepared();
      if (ready) return this.signInInFrame({ auto, loginHint, nonce: ready.nonce, app: ready.app });
      if (this.preparing) {
        return this.preparing.then(() => {
          const late = this.takePrepared();
          return late ? this.signInInFrame({ auto, loginHint, nonce: late.nonce, app: late.app }) : this.startSignIn({ auto, loginHint });
        });
      }
    }
    this.prepared = null;
    return this.startSignIn({ auto, loginHint });
  }

  async startSignIn({ auto, loginHint }) {
    const { nonce } = await this.adapter.http.request("POST", "/auth/sign-in/start");
    if (this.framed) return this.signInInFrame({ auto, loginHint, nonce });
    this.rememberReturnUrl();
    const app = await this.msalApp();
    await app.handleRedirectPromise(); // clears any interaction left over from an earlier attempt
    const request = { scopes: [...EntraAuth.SCOPES], nonce };
    if (!auto) request.prompt = "select_account";
    else if (loginHint) request.loginHint = loginHint;
    return app.loginRedirect(request);
  }

  // Finishes a sign-in after Microsoft's redirect: the ID token goes to the server once, then MSAL's cache is cleared.
  async completeSignIn() {
    const app = await this.msalApp();
    let result = null;
    try { result = await app.handleRedirectPromise(); }
    finally { this.restoreReturnUrl(); }
    const idToken = result?.idToken;
    try { await app.clearCache?.(); } catch { /* best effort: the session cookie is what JARC uses from now on */ }
    if (!idToken) return null;
    const session = await this.adapter.http.request("POST", "/auth/session", JSON.stringify({ idToken }));
    try { this.session.removeItem(EntraAuth.AUTO_TRIED_KEY); } catch { /* best effort */ } // a later open from OneJarc may start again
    return session;
  }

  // Sign-in inside OneJarc's frame, with the same server-issued nonce and the same one-time ID token check as the redirect:
  //   automatic (opened from OneJarc): MSAL ssoSilent in a hidden frame. It works when the browser lets Microsoft's sign-in
  //               cookie into that frame; otherwise { outcome: "needs-click" } and the sign-in screen offers its button.
  //   the button: MSAL loginPopup, a pop-up window (a click lets the browser open it) that closes on its own when the person
  //               is already signed in to Microsoft. Cancelled → { outcome: "cancelled" }; a blocked pop-up throws.
  // Both return to FRAME_REDIRECT_PATH. With a session the page reloads in place (JARC's normal startup, signed in).
  // app: MSAL already loaded (a prepared sign-in): then nothing before loginPopup waits.
  async signInInFrame({ auto, loginHint, nonce, app: loaded = null }) {
    if (loginHint) this.loginHint = loginHint;
    const app = loaded || await this.msalApp();
    const request = { scopes: [...EntraAuth.SCOPES], nonce, redirectUri: new URL(EntraAuth.FRAME_REDIRECT_PATH, this.config.redirectUri).href };
    if (this.loginHint) request.loginHint = this.loginHint;
    else if (!auto) request.prompt = "select_account";
    let result;
    try { result = auto ? await app.ssoSilent(request) : await app.loginPopup(request); }
    catch (error) {
      if (auto) return { outcome: "needs-click" };
      if (error?.errorCode === "user_cancelled") return { outcome: "cancelled" };
      throw error;
    }
    try { await app.clearCache?.(); } catch { /* best effort: the session cookie is what JARC uses from now on */ }
    if (!result?.idToken) return { outcome: auto ? "needs-click" : "cancelled" };
    await this.adapter.http.request("POST", "/auth/session", JSON.stringify({ idToken: result.idToken }));
    try { this.session.removeItem(EntraAuth.AUTO_TRIED_KEY); } catch { /* best effort */ }
    this.location.reload();
    return { outcome: "signed-in" };
  }

  // Ends the JARC session, then signs out of Microsoft and returns to JARC's sign-in page in the same storage mode.
  // Inside OneJarc's frame only JARC's session ends (Microsoft's sign-out page can't be framed, and OneJarc owns the
  // Microsoft sign-in there): the page reloads to JARC's sign-in screen.
  async signOut() {
    try { await this.adapter.http.request("POST", "/auth/sign-out"); } catch { /* already signed out or expired */ }
    this.adapter.useCsrfToken(null);
    if (this.framed) { this.location.reload(); return; }
    this.rememberReturnUrl();
    try { this.session.setItem(EntraAuth.SIGNED_OUT_KEY, "1"); } catch { /* best effort */ }
    this.location.assign(`${this.config.authority}/oauth2/v2.0/logout?post_logout_redirect_uri=${encodeURIComponent(this.config.redirectUri)}`);
  }

  // Resource-mode startup. Returns { mode: "dev" } (temporary sign-in as before) or, in Entra mode,
  // { mode: "entra", entra, state: "signed-out" | "denied" | "error" | "signed-in", me? }. Protected data is only requested once a
  // server session exists.
  static async prepare(adapter) {
    const config = await adapter.http.request("GET", "/auth/config");
    if (config?.mode !== "entra") return { mode: "dev" };
    const entra = new EntraAuth(config, adapter);
    let session = null, autoSignIn = null;
    try {
      if (EntraAuth.isRedirectResponse(entra.location)) session = await entra.completeSignIn();
      else {
        if (entra.returningFromSignOut()) entra.restoreReturnUrl(); // back from Microsoft sign-out: restore ?storage=…
        autoSignIn = entra.takeAutoSignInRequest(); // opened from OneJarc (?sso=1): used only if there's no session
        session = await adapter.http.request("GET", "/auth/session");
      }
    } catch (error) {
      // Microsoft returned an error or the sign-in was cancelled: offer to try again.
      if (!(error instanceof StorageError)) return { mode: "entra", entra, state: "error" };
      if (error.code === StorageError.CODES.ACCOUNT_DISABLED || error.code === StorageError.CODES.FORBIDDEN) return { mode: "entra", entra, state: "denied" };
      if (error.code !== StorageError.CODES.UNAUTHENTICATED) throw error;
    }
    if (!session) return autoSignIn ? { mode: "entra", entra, state: "signed-out", autoSignIn } : { mode: "entra", entra, state: "signed-out" };
    adapter.useCsrfToken(session.csrfToken);
    adapter.setAccount(session.user.id);
    // Account Management enforced: a pending account waits for approval (no workspace data is requested).
    if (session.accountManagement?.enforced && session.account?.status === "pending") return { mode: "entra", entra, state: "pending", me: session };
    return { mode: "entra", entra, state: "signed-in", me: session };
  }
}

// The signed-in Microsoft user, in the shape the controller already uses for the temporary sign-in.
class EntraSession {
  constructor(entra, me) {
    this.entra = entra;
    this.authenticated = true;
    this.username = me.user.displayName || me.user.email || "Signed-in user";
    this.email = me.user.email || "";
    this.isSystemAdmin = Boolean(me.isSystemAdmin);
    this.userId = me.user?.id || null; // the signed-in user's JARC ID (People columns, "You" in notifications)
    // ACCESS_POLICY=development_shared: every employee works in every workspace (display only; the server decides).
    this.sharedAccess = me.accessPolicy === "development_shared";
    this.lockedScreen = false; this.error = ""; this.lockSeconds = 0; this.attemptsRemaining = 5; this.sessionMinutesRemaining = 0;
  }
  touch() {}
  checkTimeout() { return false; } // the server enforces idle and absolute session expiry
  lock() { this.authenticated = false; } // back to the Microsoft sign-in screen
  // Signing out deletes every copy of boards saved in this browser (BoardCache) first; that never takes more than a moment.
  logout() {
    this.authenticated = false;
    const clear = typeof window.BoardCache === "function" ? window.BoardCache.clearAll().catch(() => {}) : Promise.resolve();
    return clear.then(() => this.entra.signOut());
  }
}

window.EntraAuth = EntraAuth;
window.EntraSession = EntraSession;
