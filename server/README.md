# JARC Database server

Node.js/Express server for JARC Database. One process serves:

- the existing frontend from `../site` at `/`
- the JSON API under `/api/v1`

Same origin, so the browser needs no CORS configuration. Only this server talks to MongoDB; the browser never does.

## Run locally

```sh
cd server
npm install
npm start          # http://127.0.0.1:3000/  (memory mode, no database)
npm test           # all backend tests; no database or network needed
npm run test:keep  # the same, also saving the full output to tests/.diagnostics/run-<time>.txt (last 10 kept)
```

A browser test that fails leaves `tests/.diagnostics/<time>-<file>-<test>/` with a screenshot, the page's HTML, its recent
console messages and uncaught errors, and the error (`JARC_TEST_DIAGNOSTICS=0` turns that off). The folder is ignored by Git.

`npm run dev` restarts on file changes. Settings: copy `.env.example` to `.env` (never commit `.env`).

### Data stores

| `DATA_STORE` | What it does |
|---|---|
| `memory` (default) | Stage 9 behaviour: transitional `GET/PUT /api/v1/state` kept in server memory (cleared on restart). |
| `mongodb` | Connects to MongoDB with the official driver, creates missing collections and indexes, and (outside production) serves the pre-auth resource API. Needs `MONGODB_URI` and `MONGODB_DB_NAME`. |

`MONGODB_DB_NAME` must be exactly `jarc_database`. The Atlas cluster is shared with another application, so any
other name (or a connection string whose path names another database) stops the server at startup. The connection
string is never logged or returned by the API.

## Storage modes in the browser

| URL | Mode | Where data is saved |
|---|---|---|
| `http://127.0.0.1:3000/` | LOCAL (default) | this browser's localStorage, exactly as before |
| `http://127.0.0.1:3000/?storage=api` | API (transitional) | server memory, through `GET/PUT /api/v1/state` |
| `http://127.0.0.1:3000/?storage=resource` | RESOURCE (development, needs `DATA_STORE=mongodb`) | MongoDB, through the resource endpoints below |

The modes never share data, and nothing is copied from one to another. In resource mode the browser loads workspaces,
then board summaries, then records for the board being opened: up to 2,000 records load at once (pages of 1,000),
larger boards start with a page of 200 and load the rest as needed. Saves send only what changed, with each item's
expected version; a 409 loads the latest server copy instead of overwriting. Per-user state (selection, settings,
favourites, last view, recent items, local contacts) stays in that browser. Restoring a backup is disabled in resource mode.

**Saved copies of boards (Microsoft sign-in only; `site/assets/BoardCache.js`).** A board loaded completely (≤ 2,000
records) is kept in the browser's IndexedDB, per signed-in JARC user, as the server last confirmed it (never an unsaved
edit; no tokens, cookies, comments or file contents). After a reload it is shown at once, marked "Showing the copy saved
in this browser · checking for changes…", and replaced by the server's copy through the live-update path (no save is
overwritten; a cell being edited is redrawn only when the person leaves it). A copy is used only after the server has
confirmed the session and listed the board for that person, and only if the board's version is unchanged. Other people's
copies are deleted when someone signs in, all copies on sign-out or a refused account, copies of boards no longer listed
when the board list loads; copies expire after 3 days and are bounded (40 MB, 40 boards, least recently used first).
IndexedDB unavailable or failing: boards load from the server as before. `localStorage["jarc-board-cache"] = "off"`
switches it off in one browser. In memory, at most 20 boards / 30,000 records stay loaded (least recently opened are let
go of and load again when opened). The open board is read again every 60 s only while live updates are disconnected.
Timings: `window.jarcPerf.entries` (`board-open` with its source — memory, saved copy, server — and `board-refresh`).

**Board numbers and links (`src/domain/board-public-id.js`).** Every board has a public number (`publicId`, from 100001) for
its link: `/boards/100001`. It is allocated once from an atomic counter (`counters._id = "boardPublicId"`, `$inc`) when the
board is inserted (any path: app, monday.com integration, imports), unique (`boards` index `uniq_board_public_id`, partial),
never changed by rename, move or archive, never reused, never accepted from a client. The board's `_id` stays its identity
everywhere else (records, permissions, API tokens, `/api/v1/external`, caches). The browser resolves a number only among the
boards the server listed for that person; older links by `_id` keep working and are rewritten to the number in place. Boards
from before numbers existed get theirs from `scripts/board-public-ids.js` (`plan` read-only; `apply`, idempotent; production
needs `--confirm-production` and its own approval); until then their links use the `_id`. The board API adds `publicId`.

**Keyboard shortcuts (`site/assets/KeyboardShortcuts.js`).** One registry (key, Mac/Windows labels, context, availability,
handler) behind `AppController.onKeydown` and the list shown with `?`; Quick search (Ctrl/⌘ B) over the boards already
listed. Grid keys stay in `AppController.cellKey`, copy/cut/paste in the clipboard events. A shortcut does nothing — and the
key is left to the browser — while typing, while an input method composes, behind a dialog, or where its action isn't possible.

## Endpoints

| Method and path | Purpose |
|---|---|
| `GET /api/v1` | API name and version |
| `GET /api/v1/health` | Liveness. With MongoDB it adds `"database": "connected" \| "unavailable"` (still 200; `status` becomes `degraded`). |
| `GET /api/v1/health/ready` | Readiness: 200 when the database answers, 503 `SERVICE_UNAVAILABLE` when it doesn't. |
| `GET /api/v1/state` | **Transitional, development only.** The saved state document, or `null` |
| `PUT /api/v1/state` | **Transitional, development only.** Replaces the state document (validated, 10 MB limit) |

### Resource API (`DATA_STORE=mongodb`)

Who is calling depends on `AUTH_MODE`:

| `AUTH_MODE` | Identity | Where |
|---|---|---|
| `dev` (default outside production) | the fixed "Local developer (pre-auth)" user, treated as a JARC administrator; responses carry `X-JARC-Auth: development-pre-auth` | development and tests only — refused in production |
| `entra` | Microsoft Entra ID sign-in, then a JARC server session (HttpOnly cookie); needs `DATA_STORE=mongodb` | **required in production**; the server won't start without it and every required `ENTRA_*` value |

Sign-in uses only the standard `openid profile email` scopes of the existing SPA registration — no custom API
permission, no client secret. The browser gets a single-use nonce (`POST /api/v1/auth/sign-in/start`, tied to an
HttpOnly cookie), signs in at Microsoft (authorization code + PKCE) and sends the ID token once to
`POST /api/v1/auth/session`. The server verifies it against the tenant's published keys — RS256 signature, issuer,
audience (the SPA client ID), tenant, version 2.0, expiry/not-before, issued within 10 minutes, the nonce, the user's
`oid` — and refuses access tokens and app-only tokens (401). Email and name in the request body are never trusted.

The session cookie `__Host-jarc_session` is `Secure; HttpOnly; SameSite=Strict; Path=/`; MongoDB stores only a
SHA-256 hash of it, bound to the tenant + object ID (re-checked on every request). Sessions end after `SESSION_IDLE_MINUTES` idle (default 30) and
`SESSION_MAX_HOURS` (default 8), or at sign-out (`POST /api/v1/auth/sign-out`); signing in again replaces the old
session. Requests that change data (POST/PUT/PATCH/DELETE) need the session's `X-CSRF-Token` header and an
`Origin` matching `ENTRA_REDIRECT_URI`. Users are created on first sign-in, keyed by tenant + object ID (email is
display-only); a disabled user gets 403 `ACCOUNT_DISABLED` and their session ends.

The `JARC.Admin` app role is read at sign-in and kept for the session's life. For the sensitive administrator writes
(Account Management under `/accounts`, the monday.com integration's changes, and Employee Management access and membership
changes while `ACCOUNT_MANAGEMENT` isn't `enforced`), a session whose administrator sign-in is older than 60 minutes gets
403 `REAUTH_REQUIRED`: the session stays valid, and signing in again re-reads the role from Microsoft. Reads and ordinary
requests are never affected. `GET /api/v1/auth/session` reports `adminFreshUntil` for a session carrying the role; the app
shows "For security, sign in again to continue this administrator action." with a **Sign in again** button. Under the
same rule, a session carrying the claim is also asked to sign in again for workspace member changes and the legacy state
import (`POST /api/v1/imports`), even when the person acts through a real Workspace admin membership: a known, accepted side
effect; sessions without the claim are never affected.

Each sign-in also records whether the `JARC.Admin` role was present (`users.adminRoleSeenAt` / `adminRoleClearedAt`; the first
sign-in records it either way). This is what JARC saw at the person's **last sign-in**, never a live Microsoft Entra check.
Employee Management Suspend / Revoke and Account Management Block of someone whose JARC access is active are refused, for every
administrator, when the person is a **recognised JARC administrator** (409 `TARGET_JARC_ADMIN`: an active Super Admin, the
configured `JARC_SUPER_ADMIN_*` identity, or the role seen at their last sign-in or in a live session) or when that status is
**unknown** (409 `ADMIN_STATUS_UNKNOWN`: no sign-in recorded since this check was introduced and no live session; the person
signs in to JARC once, or IT disables them in Microsoft Entra ID). `error.details.basis` names the reason. The record **never
expires**: it is cleared only by a later sign-in without the role, so a leaver whose role was removed in Entra and who never
signs in again stays protected. A Super Admin can only be demoted while another usable Super Admin (account active and JARC
access active) remains. No operation (membership removal or demotion, Suspend, Revoke, Block) may leave a workspace without a
usable Workspace admin.

The live-update stream (`GET /api/v1/events`) fails closed: if its periodic access re-read or session check fails, or the
session's `JARC.Admin` claim, the JARC access status or the account changed, the stream ends and the browser reconnects.

### Access policy (`ACCESS_POLICY`)

| Value | Who can do what |
|---|---|
| `role_based` (default; also when unset or empty) | The workspace roles below and the `JARC.Admin` app role. |
| `development_shared` | **Development collaboration.** Every signed-in employee of the configured tenant can create workspaces and acts as WORKSPACE_ADMIN in every workspace: see, create, edit and delete boards, columns, groups and records, edit and delete workspaces, move boards. New workspaces are visible to everyone at once (they live in MongoDB). |

Any other `ACCESS_POLICY` value (another spelling, case or surrounding spaces) **stops startup** with a configuration error
naming the allowed values, so a typo can never switch shared access on or off silently. `JARC_BETA_OPEN_EDITING` is parsed the
same way: `true` turns it on; unset, empty or `false` leave it off; anything else stops startup.

`development_shared` changes only who may do what after sign-in. Microsoft sign-in, the session cookie, CSRF, the
tenant/audience/issuer/expiry checks and disabled-account lockout all still apply, and these stay restricted:
imports (`JARC.Admin` only) and membership changes (a real WORKSPACE_ADMIN membership or `JARC.Admin`), so nothing
granted by the shared policy outlives it. The server logs a warning at startup while it is on; signed-in responses
(`/auth/session`, `/me`) report `accessPolicy` and `canCreateWorkspaces`.

**Switching back to role-based access before production rollout**
1. Set `ACCESS_POLICY=role_based` (or remove the variable) and redeploy. No data migration is needed.
2. From then on employees see only workspaces they are members of; `JARC.Admin` holders see all.
3. Each workspace created during shared development has its creator as WORKSPACE_ADMIN; everyone else needs to be added.
   A `JARC.Admin` (or that creator) adds members with `POST /api/v1/workspaces/:id/members`. Review
   `workspaceMembers` and assign `JARC.Admin` in Entra (Enterprise applications → Users and groups) first, so every
   workspace has the right admins.
4. Data, boards and records are unchanged; activity history keeps the real employee who made each change.

## Search index and slow-request log

| Setting | Values | Effect |
|---|---|---|
| `RECORD_SEARCH_INDEX` | `off` (default), `shadow`, `on` | `off` writes nothing. `shadow` keeps the `recordSearch` collection current and compares it with the regular search, logging only counts. `on` answers plain searches from it once it has caught up (searches with status, priority or assignee filters stay on the records). The collection is derived from `records` and rebuilt by the catch up at start; `records` is never written. |
| `SLOW_REQUEST_MS` | milliseconds, default `2000`, `0` turns it off | Logs slower API requests: method, route pattern, status and time only. |
| `MONGO_SLOW_COMMAND_MS` | milliseconds, default `500` (at least 1) | MongoDB commands at least this slow are listed on System Health: command and collection name, time, result. Never a filter or a document. |

## System Health, Integration Reliability and Activity History (JARC administrators)

The **System Health** page (sidebar, shown only to people with the JARC.Admin role; the server checks the role on every
request and answers 403 to anyone else) reads two read-only endpoints:

| Endpoint | What it returns |
|---|---|
| `GET /api/v1/admin/system-health` | Backend and MongoDB status (ping time), API requests by **route pattern** (count, average, p50, p95, p99, server-error rate), slowest and failing endpoints, a per-minute trend for the last hour, recent errors (500s, 403s, 413s, 429s) with their request ID, slow MongoDB commands, monday.com and Google Drive health (last success, last failure and its code, retries, time-outs, rate limits, recent history), and background jobs (monday.com jobs, Excel/CSV imports, the search index, and — for Google Drive administrators only — the attachment import's runs). |
| `GET /api/v1/admin/activity` | The audit trail (`activities`), newest first: `q` (summary or field name), `action` (`record.updated`, or a prefix such as `record.`), `actor` (name), `boardId`, `from`, `to` (ISO dates), `limit` (1–100, default 50) and `before` (the `next` cursor of the previous page). Values of fields whose names look like secrets are shown as `[redacted]`; long values are cut to 200 characters. |

How it works and what it keeps:

- Every API response carries **`X-Request-Id`** (the caller's own when it is 8–64 letters, digits, `.`, `_` or `-`; otherwise a new
  one). It is written into server log lines for errors, into new activity entries (`requestId`), and listed with recent errors, so
  one failure can be followed from the browser to the log and the audit trail. Browser errors carry it as `error.requestId`.
- Figures are kept **in memory with fixed limits** (200 route patterns × 200 recent timings, 2,000 overall timings, 50 recent
  errors, 50 slow commands, 60 one-minute buckets, 50 history entries per integration) and reset when the server restarts.
  Nothing new is written to MongoDB: there is no new collection and no new index.
- Recorded: route patterns, status and error codes, durations, MongoDB command and collection names, integration status and
  reason codes. Never: URLs as sent, query strings, request or response bodies, cookies, tokens, names or record values.
- The monday.com and Google Drive clients already retried with backoff (only where safe: reads, resumable upload chunks) and
  time out; they now also report each attempt. Their behaviour is unchanged.
- Activity History is a view of the existing append-only `activities` collection; there is still no API to change or delete
  entries, and the identity in each entry comes from the signed-in session, never from the request.

### Account Management (`ACCOUNT_MANAGEMENT`, Phases M4.3–M4.4A)

| Value | Effect |
|---|---|
| `off` (default) | Unchanged behaviour. |
| `staged` (observation mode; allowed in production) | New sign-ins are recorded as **pending** accounts; the Super Admin reviews people in **Settings → Account Management** and records roles and workspaces. Roles and pending status are **not enforced** (`ACCESS_POLICY` / `JARC_BETA_OPEN_EDITING` still decide access, and the page says so). Blocking applies immediately. |
| `enforced` (refused at startup in production until separately approved) | Account roles decide access: Super Admin (every workspace, account management), Admin (manages assigned workspaces), Editor (edits assigned workspaces), Viewer (reads assigned workspaces). Membership roles are capped by the account role. Pending accounts reach nothing but their own session. `development_shared` and beta open editing are **ignored**; the `JARC.Admin` app role alone grants nothing. Users who signed in before Account Management ("not reviewed") keep exactly their membership roles until reviewed. |

`JARC_SUPER_ADMIN_TENANT_ID` + `JARC_SUPER_ADMIN_OBJECT_ID` (optional `JARC_SUPER_ADMIN_EMAIL`) name the intended first
Super Admin. Being configured grants nothing: that person signs in with exactly these verified Entra claims **and** the
`JARC.Admin` app role, then claims the role once with a typed confirmation. Every account change is recorded in
`accountAudit`. Blocking an account (or, under `enforced`, giving it a role below Admin) is refused with 409
`LAST_USABLE_WORKSPACE_ADMIN`, naming the workspaces, when it would leave a workspace without a usable Workspace admin. See `monday-migration/m43-account-management.md` for the transition plan.

Permissions per workspace: **VIEWER** reads; **MEMBER** edits boards, records, columns (add/rename), groups and views;
**WORKSPACE_ADMIN** also deletes or retypes columns, removes options, archives/deletes/moves boards, edits the
workspace and manages members; **SYSTEM_ADMIN** (the `JARC.Admin` app role) creates and deletes workspaces and
imports data. Not a member → 404; not allowed → 403. Every check uses the stored resource's workspace.

| Method | Path | Notes |
|---|---|---|
| GET | `/api/v1/auth/config` | Public: sign-in settings for the browser (tenant, SPA client ID, authority, scopes, redirect URI) |
| POST | `/api/v1/auth/sign-in/start` | Public: a single-use sign-in nonce (10 minutes) |
| POST | `/api/v1/auth/session` | Public: `{ idToken }` → verified → session cookie + `{ user, isSystemAdmin, csrfToken, expiresAt }` |
| GET | `/api/v1/auth/session` | The current session (user, CSRF token, expiry) |
| POST | `/api/v1/auth/sign-out` | Ends the session and clears the cookie |
| GET | `/api/v1/me` | The signed-in user, admin flag and workspace roles |
| GET / POST | `/api/v1/workspaces/:workspaceId/members` | List (any member) / add an existing user by `userId` or exact `email` (admins) |
| PATCH / DELETE | `/api/v1/workspaces/:workspaceId/members/:memberId` | Change role / remove (admins); the last admin can't be demoted or removed |

| Method | Path | Notes |
|---|---|---|
| GET / POST | `/api/v1/workspaces` | POST: `{ name, description?, icon?, color?, position? }` |
| GET / PATCH / DELETE | `/api/v1/workspaces/:workspaceId` | PATCH needs `expectedVersion`; DELETE needs `?expectedVersion=` and cascades |
| GET / POST | `/api/v1/workspaces/:workspaceId/boards` | POST: `{ name, columns?, groups?, savedViews?, ... }` |
| GET / PATCH / DELETE | `/api/v1/boards/:boardId` | DELETE cascades to the board's records |
| GET / POST | `/api/v1/boards/:boardId/records` | GET: `limit` (1–1000, default 50; at most 200 with `filter`, `orderBy`, `q` or `group`), `cursor`, `sort` (`position`\|`createdAt`\|`updatedAt`), `dir`, `groupId`, `status`, `archived` |
| GET / PATCH / DELETE | `/api/v1/records/:recordId` | PATCH `{ expectedVersion, values?, groupId?, position?, archived?, pinned? }`; a stale version → 409 |
| POST | `/api/v1/boards/:boardId/records/batch` | Create up to 5,000 records in one transaction (CSV import, duplicate board, undo) |
| PATCH | `/api/v1/boards/:boardId/records` | `{ items: [{ id, expectedVersion, ...changes }] }` — bulk edits and reorders; one stale version → 409, nothing written |
| POST | `/api/v1/boards/:boardId/records/delete` | `{ records: [{ id, expectedVersion }] }` — multi-delete; already-deleted records are skipped |
| POST | `/api/v1/boards/:boardId/columns` | Add a column (`index`, `copyFrom` to duplicate); existing records are filled in the same transaction |
| DELETE | `/api/v1/boards/:boardId/columns/:key` | Delete a column and its values (`?expectedVersion=&dryRun=`) |
| POST | `/api/v1/boards/:boardId/columns/:key/type` | Change type `{ expectedVersion, type, multiple?, previewToken? }`; only when lossless on every record, else `400 CONVERSION_REFUSED` (see below; `?dryRun=true` → `{ dryRun, affected, ...counts, previewToken }`) |
| PUT | `/api/v1/boards/:boardId/columns/:key/options` | Rename/remove options; values that used them are rewritten (`?dryRun=true`) |
| DELETE | `/api/v1/boards/:boardId/groups/:groupId` | Delete a group, moving its records (`?expectedVersion=&moveTo=<groupId>|none`) |
| POST | `/api/v1/boards/:boardId/move` | Move a board (and its records) to another workspace |
| GET | `/api/v1/boards/:boardId/activity` | Board history, newest first (`limit` ≤ 200). Read-only |
| POST | `/api/v1/imports[?dryRun=true]` | Development migration of a state document or browser backup; all or nothing, refuses repeats |

Labels, column order, visibility, widths, adding/renaming groups and saved views use `PATCH /api/v1/boards/:boardId`.
Board lists include `recordCount` (active records).

**Column display settings** (`settings`, optional, G3 / D12). Display only: stored values never change, and sorting, filters,
search, CSV export (raw stored values) and every API keep the raw value. One allow-listed shape per type, checked by the
registry shared with the browser (`site/assets/ColumnTypes.js` `cleanSettings`, through `domain/column-types.js`), at most
4 KB of JSON; unknown keys, wrong kinds and out-of-range values are `400 VALIDATION_ERROR`:
- number: `precision` (0–6; absent = automatic), `thousands` (default `true`), `prefix` / `suffix` (≤ 8 characters, no `<` `>`), `align` (`right` | `left`)
- date: `displayFormat` (`medium` "Mar 5, 2026" | `long` | `iso` | `dmy` | `mdy`), `weekday` (default `false`)
- text: `wrap` (default `false`, up to 3 lines); link: `display` (`url` | `text`: the address without `https://` / `www.`)

**Storage:** never inside `columns`. They are kept in the board's optional top-level field `columnSettings`
(`{ <column key>: <settings> }`, absent when no column has any), written in the same versioned update as the columns, and
merged into `columns[].settings` when the session API returns a board. An entry is used only if it fits the column's current
type, so an entry for a deleted column or for a column whose type changed is ignored (and dropped on the next column write).
Values equal to the default are not stored (no migration; existing boards are unchanged). `PATCH /boards/:id` with `columns`:
a column sent **without** `settings` keeps the stored ones (pages that don't know the field never erase it); `settings: null`
clears them; an object replaces them. `POST …/columns` accepts them (a duplicate gets the ones the page sends); a type change
keeps only the keys the new type defines; deleting a column removes its entry. The same permission as other column edits
(MEMBER; not on read-only synced boards). The external Board API, CSV export and the Fabric API don't expose them.
`GET /api/v1/features` has `columnSettings: true` (a capability of this version, not a switch); the browser sends `settings`
only when it is true, and if a write is refused it asks `/features` again and, when the server no longer has the capability,
sends the same write once more without them.

**Rollback procedure (G3):** redeploy the previous release (`3f51351`, or any later one); there is no data step. Releases
before G3 never read or write `columnSettings` and update boards field by field, so every board keeps working (edits, add /
duplicate / delete column, type changes; tested in `tests/column-settings-g3-rollback.test.js` against `3f51351` on the same
data), the settings simply aren't shown, and they show again when G3 is redeployed. Pages opened before the rollback stop
sending settings by themselves (above); a reload is enough otherwise. Only if the owner ever wants the settings gone (a data
change needing approval): `db.boards.updateMany({ columnSettings: { $exists: true } }, { $unset: { columnSettings: "" } })`.

**Column type changes** (`src/domain/column-conversion.js`, `BoardSchemaService.changeType`). A change is made only when it
is lossless on **every** record of the board (one column of every record is read; never loaded rows or a sample), and it is
checked again inside the transaction that writes. Otherwise nothing is written and the answer is `400 CONVERSION_REFUSED`
(`409` with `reason: "PREVIEW_STALE"`), whose message ends with **"Your data has not been changed."** and whose `details` are
`{ from, to, total, populated, convertible, incompatible, lossy, examples, reason, allowed: false, tooLarge, rewrites, limits }`:
- `reason`: `INCOMPATIBLE_VALUES`, `PEOPLE_REFERENCES` (People columns with values can't change type), `TOO_MANY_OPTIONS`
  (a Dropdown would need more than its option limit), `BOARD_TOO_LARGE` or `PREVIEW_STALE`.
- `lossy` counts values by cause: `truncatedMulti` (several entries → one; several-value Dropdown → one value, Status, Text…),
  `leadingZero` (`00123` → number), `longNumber` (more than 15 significant digits), `invalidDate`, `ambiguousDate`
  (`03/04/2026`), `tooManyOptions` (labels over the limit), `peopleReferences`.
- `examples`: at most 3 values that don't fit, masked (digits → 9, letters → a, at most 20 characters); never logged.
- Strict rules: **Number** accepts `-`, digits and one `.` only (no thousands separators, spaces, `+`, exponent or leading
  zeros, at most 15 significant digits); **Date** accepts real `YYYY-MM-DD` dates only; **Link / Email / Phone** use the value
  rules below; **Checkbox** accepts `true` / `yes` / `1` (ticked) and empty.
- **BOARD_TOO_LARGE:** boards with more than **2,000** records, or more than 2,000 values to rewrite, are refused (with their
  counts) until the resumable converter exists. Add a new column of the type you need instead.
- **Stale preview:** the dry run returns a `previewToken` over the board version and the column's values; sending it with the
  change refuses it (`409 PREVIEW_STALE`) if any value changed in between. A stale `expectedVersion` is `409 CONFLICT`.
- Refused before any value is read (`400 VALIDATION_ERROR`): the Item column, to or from Connect, Mirror, Files or Group.
  A duplicated column (`copyFrom`) must keep the original's type and one/several setting, and a Connect column's linked
  board (`link.boardId`) can't be changed once set.

**Connect and Mirror cells in the browser's CSV export** (`AppController.csvLine`). These values are worked out on the server
(`/related`) only for rows already loaded on screen, so the export marks what it can't fill instead of leaving a blank that
reads as "no value". Precedence, first match wins (no-leak order, Column plan doc 43 §8.3):
1. `[restricted]`: the server lists the column in `restrictedColumns` (this reader can't open the linked board or its column),
   with Connect on or off, before or after any `/related` answer, whatever the source holds;
2. `[linked board deleted]`: only when the server's `brokenColumns` name it (sent only to someone authorized for the deleted
   board's former context);
3. `[unavailable]` (Mirror): the server says unavailable (Connect or source column missing, a source type it can't show,
   relations unavailable, `JARC_MIRROR_COLUMNS` off or out of scope), the Mirror's Connect column is missing on this board,
   or the browser doesn't read relations (not server mode);
4. `[not loaded]`: no answer in this browser for this row yet (never drawn, request pending or failed); `[partial]` when the
   server stopped at one of its bounds;
5. a blank cell: only a loaded, permitted, empty value;
6. the value, with `[shortened]`, `[+N more]` or `[partial]` marks where they apply.

Steps 4–6 are reached only for columns the server didn't report restricted, so the markers never reveal whether a source the
reader can't see exists or holds a value. The markers disclose an incomplete export; they don't complete it. Stored values,
the token API (Mirror always `null`) and the server are unchanged.

**Refresh after a lost live connection** (`AppController.refreshRelatedAfterReconnect`, `BoardModel.expireRelated`). When the
live-update stream returns to `live` after having been lost (not on the first connection), the open board's cached Connect and
Mirror answers are marked expired and the rows on screen are asked for again in one batched `/related` request (≤ 200 rows each),
so the current authorization and `JARC_MIRROR_COLUMNS` scope apply (for example after a restart with another value). What is
shown stays until the fresh answer replaces it. Only boards with Connect or Mirror columns in a browser that reads relations
make the request. Tested in `tests/mirror-reconnect-refresh.test.js` and `tests/mirror-csv-markers.test.js`.

IDs are 24-character strings (`id`); dates are ISO 8601. Errors always use
`{ "error": { "code": "...", "message": "...", "details"? } }`. Unknown `/api` paths return a JSON 404.

## Microsoft sign-in in the browser (resource mode, `AUTH_MODE=entra`)

Open `http://localhost:3000/?storage=resource` (use `localhost`, not `127.0.0.1`: it must match the registered
redirect URI). The page reads `GET /api/v1/auth/config`, loads MSAL Browser from this server
(`/vendor/msal-browser.min.js`, pinned, no CDN) and shows **Sign in with Microsoft**. After Microsoft's sign-in page
(authorization code flow with PKCE, your organization's accounts only) the app returns to the same URL, exchanges the
ID token for a JARC session once, clears MSAL's cache and only then loads data. After that the browser holds no
token: the session cookie is sent automatically and changes carry the CSRF token (same origin only). A refresh keeps
you signed in until the session ends; an expired session or disabled account gets its own screen. Sign-out ends the
JARC session, signs out of Microsoft and returns to the sign-in page.

Required on the existing SPA registration: the redirect URI (`http://localhost:3000/` locally, the https production
URL later) under **Single-page application**, with both implicit-grant boxes (access tokens, ID tokens) left
unchecked — authorization code + PKCE returns the ID token from the token endpoint — and the `JARC.Admin` app role
(assigned to JARC administrators) under **App roles**. No API permission beyond Microsoft Graph `openid`, `profile`,
`email` is needed (MSAL also adds `offline_access`); no client secret, certificate or exposed API scope. Entra only
puts `email` in a member's ID token when the `email` optional claim is added under **Token configuration**; without
it JARC shows `preferred_username` (usually the work address) instead.
Local mode (`/`) and `?storage=api` keep the temporary sign-in.

**Opened from OneJarc.** With `?sso=1` (and optionally `&login_hint=<work email>`, which OneJarc adds) and no JARC
session, sign-in starts by itself, without the account picker; both parameters leave the address bar at once and a tab
tries at most once until a sign-in succeeds.

**Inside OneJarc's frame** (`FRAME_ANCESTORS=https://onejarc.jarcgroup.ph`). Pages then allow only JARC itself and those
sites to frame them (`frame-ancestors`, no `X-Frame-Options`); the JSON API stays unframable. Microsoft's pages refuse
frames, so inside the frame sign-in uses MSAL `ssoSilent` (a hidden frame, automatic when opened from OneJarc) or, when the
browser keeps Microsoft's cookie out of it, **Sign in with Microsoft** opens a pop-up (`loginPopup`) that closes on its
own when the person is already signed in. Both return to `/auth/blank.html`, an empty page with no script: add
`https://<this site>/auth/blank.html` as an extra **Single-page application** redirect URI. The ID token goes through the
same one-time check; then the frame reloads, signed in. Sign-out inside the frame ends the JARC session only (OneJarc
owns the Microsoft sign-out). JARC's session cookie is `SameSite=Strict`, so it reaches the frame only when OneJarc and
JARC share a registrable domain (`onejarc.jarcgroup.ph` and `database.jarcgroup.ph` do; two `*.up.railway.app` addresses
don't), and the browser must allow pop-ups for this site the first time.

## Temporary parts

- `MemoryStateRepository` keeps the state **in server memory only**. Restarting the server clears it.
- `GET/PUT /api/v1/state` (TRANSITIONAL) saves the whole document at once with no authentication. Resource mode no
  longer needs it; it stays until resource mode replaces API mode everywhere. It is disabled when `NODE_ENV=production`.
- `AUTH_MODE=dev` is for local development only (no Microsoft sign-in; the temporary browser sign-in is used).

## Google Drive attachment storage

Off unless `GOOGLE_DRIVE_ENABLED=true`: while off, no Google code runs and its routes don't exist. Code: `integrations/google-drive/` and `routes/google-drive.js`.

- **People:** employees sign in with Microsoft, and JARC checks their workspace role on every request as it does for any attachment. They never need a Google account, and no Google token or Drive ID reaches a browser.
- **Bytes and metadata:** new files go to Drive. The `attachments` document keeps the original name, type, size, SHA-256, uploader, record and `storage: { provider: "gdrive", key: <Drive file ID> }`. In Drive a file is named `<attachment ID>.<ext>`.
- **Existing files:** read from wherever their document says. Nothing is moved.
- **Scope:** only `drive.file`. It can't reach folders or files JARC didn't create, so JARC creates and uses its own folder, "JARC Attachments". Service accounts can't own files, so this is a normal Google account connected by OAuth.
- **Who sees and who manages:** every signed-in employee sees the Google Drive card with its state (Connected, Not connected, Reconnect required, Unavailable). Only the people whose Entra object IDs are in `GOOGLE_DRIVE_ADMIN_OIDS`, within `ENTRA_TENANT_ID`, can connect, reconnect, test or disconnect it. Only they see the Google account, the folder and error details. The server checks this on every management request and again on the return from Google. `JARC.Admin` alone doesn't grant it, and an empty list means nobody. Attachments themselves follow the usual record permissions.
- **Connecting:** a Google Drive administrator, on the Integrations page, with the account in `GOOGLE_DRIVE_ACCOUNT_EMAIL`. The OAuth state is single use, valid for 10 minutes, and bound to the provider, the session and the browser. Nothing is saved until a test file has been written, read back and removed.
- **Tokens:** the refresh token is encrypted (AES-256-GCM, `GOOGLE_DRIVE_TOKEN_KEY`) in `integrations`. Replacing that key alone means reconnecting; with `GOOGLE_DRIVE_TOKEN_KEY_PREVIOUS` = the old key it is re-encrypted instead (see *Rotating the keys* under API tokens); files aren't affected. If Google refuses the token, the connection shows "Reconnect required" and Drive attachments answer 503 until it's reconnected.
- **Removing:** moves the file to Google Drive Trash, marked `jarcKind: removed`, so a file restored there is never removed again by the sweep. It doesn't return to the record by itself: find it by the attachment ID in the activity log. Google empties Trash on its own schedule.
- **Disconnecting:** JARC forgets the token, and only revokes it at Google while no attachment is stored in Drive. Google says revoking removes everything granted to the project, and doesn't say `drive.file` access to existing files returns afterwards. So don't remove JARC's access in the Google account, or delete the Cloud project, while Drive holds attachments. Connecting and **Test connection** check a sample of existing files and warn if any can't be reached.
- **Publishing status:** the OAuth client must be **In production** in Google Cloud. In Testing, refresh tokens with this scope expire after 7 days. Reconnect once after changing it.
- **Migration:** the monday.com migration refuses `gdrive` as a target.

To turn it on:

1. Add `https://<JARC address>/api/v1/integrations/google-drive/callback` to the OAuth client's Authorized redirect URIs.
2. Set `GOOGLE_DRIVE_CLIENT_ID`, `GOOGLE_DRIVE_CLIENT_SECRET`, `GOOGLE_DRIVE_REDIRECT_URI`, `GOOGLE_DRIVE_TOKEN_KEY`, `GOOGLE_DRIVE_ACCOUNT_EMAIL` and `ATTACHMENTS_GDRIVE_MAX_TOTAL_MB`, plus `GOOGLE_DRIVE_ADMIN_OIDS` (your Entra object ID: Entra admin center → Users → your profile → Object ID), then `GOOGLE_DRIVE_ENABLED=true`.
3. As a Google Drive administrator, choose **Connect Google Drive** on the Integrations page. New attachments still go to the current store.
4. When it has been checked, set `ATTACHMENTS_STORE=gdrive`. Setting it back only affects new uploads; files already in Drive stay readable as long as Google Drive stays enabled.

## Machine Installation Database attachment import (temporary)

The monday.com records migration (M5) left the board's files on monday.com. This one-off import moves them into Google Drive, onto the records they belong to (`services/mid-attachment-run.js`, `routes/mid-attachments.js`; the file writer it shares with the migration tool is `files/migration-writer.js`). It runs **inside the server**, because only the server holds the Google Drive connection.

- **Switched on only for the import:** while `MID_ATTACHMENTS_MIGRATION` is unset, its routes don't exist and its worker does nothing. When it's set, it also needs `MID_MIGRATION_MONDAY_TOKEN`, a monday.com token that can read the board (a secret), plus `GOOGLE_DRIVE_ENABLED=true`. `MID_MIGRATION_CONCURRENCY` (1–3, default 2) sets how many files run at once. Remove all three when the import is done.
- **Who:** only Google Drive administrators (`GOOGLE_DRIVE_ADMIN_OIDS`), from the Integrations page. `JARC.Admin` alone isn't enough. Every endpoint is checked on the server.
- **The plan:** `node server/scripts/mid-attachments-plan.js` builds it from the Git-ignored local migration files, into `monday-migration/mid-attachments-plan.json`. It contains real file names, so it never belongs in Git. The administrator uploads it on the Integrations page, and the server checks every entry against production. Its SHA-256 names the run (`mid-…`).
- **Steps, each started by hand:**
  1. **Dry run:** read-only. It checks the record, the item mapping, the Files column and any existing attachment, plus Google Drive and JARC capacity, and optionally that monday.com still has every file at the expected size (about 80 seconds for 6,000 files). It runs in the background: the request returns a check ID at once and the page shows its progress. The result is kept in server memory only, for 2 hours, one dry run at a time.
  2. **Prepare:** from a completed dry run less than an hour old, with nothing blocked. It records the run and one entry per file in the background. Repeating it, or finishing one a restart interrupted, adds nothing; an existing prepared run is kept as it is.
  3. **Start the 20-file pilot, then the full run** (the full run is refused until a pilot has finished with at least one file imported). Each start needs an explicit confirmation and enough storage, and records a read-only snapshot of the board's records, item mappings, attachments and storage use, which Verify compares against. No database backup is required. You can pause, resume or stop at any time.
  - **What "enough storage" means:** Google Drive's free space comes from the account's actual quota as Google reports it at that moment (`about.storageQuota`), whatever plan the account has, never from an assumed size. It must cover what's still to import plus a margin (256 MB, or 5% if larger). Separately, JARC's own `ATTACHMENTS_GDRIVE_MAX_TOTAL_MB` must leave room for what's still to import, counting everything already stored in Drive. Each file also reserves its size against that limit before it's stored.
  4. **Verify:** a read-only reconciliation of the attachments, mappings and the run's Drive files, comparing size and SHA-256, plus re-downloading a sample.
  5. **Roll back**, typing `ROLLBACK <run>` to confirm: this run's Drive files go to Trash, and its attachments, asset mappings and storage counters are removed. Nothing else changes.
- **Each file:** the server gets a fresh download link from monday.com and reads the file to exactly the inventoried size, computing its SHA-256. The migration's own writer then stores it with a pre-generated Drive ID, so it can't be duplicated, and verifies it. The file is tagged `jarcKind: mig` and `jarcRun` in Drive, so the sweep never touches it.
  - **Temporary problems** retry with backoff, up to 5 attempts.
  - **A full or disconnected Drive, or a refused monday.com token,** pauses the run.
  - **Permanent problems,** such as a missing record or a file gone from monday.com, fail that file only.
- **What's kept:** original names (JFIF names too, served as JPEG), HEIC as download-only, and CSV as download-only. Records are never written.

- **A file whose content isn't the type its name says** (monday.com infers the type from the name, so a JPEG saved as `photo.png` is planned as PNG): the bytes' signature decides. When they are another accepted *image* type, the file is stored as that type, named with its real extension (`photo.jpg`), with the original name in `imported.originalName` and `imported.typeCorrection: { declaredType, detectedType, originalName }`. Content that matches no accepted type, or a different kind (a "PNG" that is really a PDF, CSV or HTML), is still refused with `UNSUPPORTED_FILE_TYPE`. The upload guard checks the bytes against the type they are stored as, so validation is unchanged.
- **One failed file** of a finished (completed, paused or stopped) run, from its row on the Integrations page:
  - **Inspect** (`GET …/runs/<run>/items/<asset>/inspect`): read-only. It downloads the file from monday.com and reports its size, SHA-256, the type its name implied, the type its content shows, and whether a retry would pass the type check. It writes nothing.
  - **Retry this file** (`POST …/runs/<run>/items/<asset>/retry`, typing `RETRY <asset>` to confirm): only a failed file, only when no other file of the run is waiting. That file goes back in line and the run runs with an allowance of exactly one, then ends completed again. Files already imported are not touched. The failed attempt's leftover document, and any Drive object under its old ID, are removed before the file is stored under a new one, and the unique indexes (one attachment per source asset, one mapping per asset) make a second copy impossible. The first failure stays on the item as `previousError`.
## Search index, forms and imports

**Search index** (`RECORD_SEARCH_INDEX`, `services/record-search-index.js`). With `on`, global and board search, including status, priority and assignee filters, answer from the `recordSearch` collection, once a catch up has verified it complete. A failed update takes it out of use until it has been repaired and verified again; until then search answers from the records. `node scripts/search-index.js verify|rebuild --target local --db <db>` checks or repairs it (production verify is read-only; a production rebuild needs `--confirm-production`).

**Forms** (`routes/forms.js`, `services/form-service.js`). Internal only: every route needs a signed-in session and the usual workspace role. Admins design forms, members submit them, and a submission is an ordinary record change. No public form exists, and a definition can't create one.

**Excel and CSV imports** (`routes/imports.js`, `services/import-job-service.js`, `services/workbook-runner.js`, `workers/workbook-worker.js`, `domain/spreadsheet.js`, `domain/workbook-structure.js`). A guided wizard makes a **new board** from a file, such as a monday.com export. Up to 25 MB and 100,000 rows; a wide file reaches the 25 MB limit first (about 40,000 rows at 84 columns). Files are read and every row is checked on a worker thread, so the app stays responsive. Imported columns are text unless chosen otherwise, which keeps IDs, leading zeros and dates as written. A file with an unclear structure needs a person's decision before it can start. The job is paced for Atlas Flex, resumes after a restart, and every row has a fixed `legacyId`, so an interrupted batch can run again without repeating a row. A file's rows are kept in `importBatches` only until its job ends (7 days at most if abandoned). `.xls` and password-protected workbooks are refused. Importing into an existing board is refused until a safe undo exists. A new board can be removed again through the import, in paced batches, as long as nobody has changed it.

## Optional features

Each has its own switch. Only `true` or `false` are accepted; anything else stops startup. Unset means **off in production** and on elsewhere.

| Variable | Feature | Production default |
| --- | --- | --- |
| `JARC_FEATURE_FORMS` | Native forms | off |
| `JARC_FEATURE_IMPORTS` | Excel and CSV import wizard (new boards only) | off |

While a feature is off:

- **API:** its routes aren't mounted, so every path answers `404` like an unknown path, including for administrators and direct API calls. Without a session the answer stays `401`.
- **Screens:** the Forms button and the Excel and CSV import option are hidden. The browser asks `GET /api/v1/features`, and shows nothing if it can't tell.
- **Background work:** the import worker doesn't run. An unfinished import waits, for as long as its uploaded rows are kept (7 days).
- **Database:** its collections and indexes aren't created at startup. Forms and imports already stored are kept and return when the feature is on again.

The existing browser import of CSV and JSON files (up to 5,000 rows) is not part of this switch.

**Who may import:** JARC's usual rules: a signed-in session and the MEMBER role in the workspace, the same as creating a board. With `ACCESS_POLICY=development_shared` or `JARC_BETA_OPEN_EDITING=true`, that means every signed-in employee, in every workspace.

## API tokens

Other systems (Power BI, Power Automate, n8n, Excel, scripts) read JARC through an API with a token (API key), and, with a key created with **Read and write records** access while external writes are switched on, create, update and archive single records (see *Writing records* below). It is off in every environment until switched on.

| Variable | Values | Effect |
|---|---|---|
| `JARC_FEATURE_API_TOKENS` | `true` or `false`, default off | While off, the paths don't exist, the Developer Center (profile menu → Developer) and the board and column API items are hidden, and nothing is added to the database. Needs `AUTH_MODE=entra`. |
| `JARC_API_TOKEN_KEY` | 32 random bytes, base64 (`openssl rand -base64 32`). Required when on | Tokens are stored as digests keyed with this secret. Replacing it alone ends every existing token (see *Rotating the keys* below). |
| `JARC_API_TOKEN_KEY_PREVIOUS` | Optional, same format, must differ from `JARC_API_TOKEN_KEY` | Key rotation: the key being retired. Tokens stored under it keep working and are re-hashed under the current key on their next use (audit `token.rehashed`). Unset: unchanged behaviour. |
| `JARC_API_TOKEN_REVEAL_KEY` | Optional, same format (32 random bytes, base64). A key **of its own**: startup stops if it equals `JARC_API_TOKEN_KEY`, its `_PREVIOUS`, `EMPLOYEE_ID_KEY`, `GOOGLE_DRIVE_TOKEN_KEY` (or its `_PREVIOUS`) or `MONDAY_TOKEN_KEY`, or if it is malformed. Needs `JARC_API_TOKEN_KEY` | While set, a key created or rotated from then on is also stored **encrypted** (AES-256-GCM, bound to its own document and owner) so that its **owner, and only its owner**, can see it again in the app (see *Viewing a key again* below). Unset: nothing is stored or shown, exactly as before. It never affects whether a key works. **Changing or removing it later needs a separately reviewed migration plan** (there is no re-encryption tool). |
| `JARC_API_TOKEN_REVEAL_KEY_PREVIOUS` | Optional, same format, must differ from `JARC_API_TOKEN_REVEAL_KEY` and from the keys above; needs it | Only as part of such a reviewed plan: the reveal key being retired. Copies encrypted with it can still be viewed while it stays set; new copies always use the current key; existing copies are **not** re-encrypted, so removing it makes them unviewable. |
| `EMPLOYEE_ID_KEY` | Optional, same format | The key of Employee Management profile IDs, workspace references and history cursors instead of `JARC_API_TOKEN_KEY` (the default). Set it to the OLD `JARC_API_TOKEN_KEY` when rotating to keep profile IDs stable. |
| `JARC_API_TOKEN_RATE_PER_MINUTE` | 10 to 6000, default 120 | Requests per minute for each token, counted per server process. |
| `JARC_FEATURE_API_WRITE` | `true`, `restricted` or `false`; unset or empty = off | External writes. Off: the three write routes answer `403 WRITE_DISABLED`, issuance refuses `records.write`, and `/options` reports `writeAvailable: false`. `true`: writes on every board a key can reach. `restricted`: writes only on the boards in `JARC_API_WRITE_BOARD_IDS` (required). Any other value stops startup. Reads are unaffected either way. |
| `JARC_API_WRITE_BOARD_IDS` | Only with `restricted`: 1 to 20 different boards, separated by commas | Each entry is a board ID (24 hexadecimal characters, any case) or a board number (digits only, as in `/boards/{number}` links); spaces around entries are ignored, e.g. `JARC_API_WRITE_BOARD_IDS=100012, 64b0c0ffee0123456789abcd`. Writes on any other board answer `403 WRITE_BOARD_NOT_ALLOWED` for every key, API administrators included; creating or rotating a write key whose boards aren't all listed is refused the same way (read-only keys are unaffected); `/options` adds `writeBoardsRestricted: true` and `canWrite: false` on unlisted boards. Startup stops on: `restricted` without a list (there is never a fallback to every board), an empty entry (`a,,b`, a trailing comma), an invalid entry, a duplicate, more than 20 entries, or `true` together with a non-empty list (ambiguous: use `restricted`). While writes are off a list is checked the same way but inert (the startup log says so). Set to an empty string it counts as unset. The startup log gives the count only: `API writes: restricted to N board(s)`, `API writes: on (all boards)` or `API writes: off`. |
| `JARC_API_WRITE_RATE_PER_MINUTE` | 1 to 600, default 30 | Writes per minute for each key (apart from reads), per server process; at most 2 writes in flight per key. |

**Rollback with restricted writes:** code from before `restricted` existed (5e317fa and earlier) refuses to start on `JARC_FEATURE_API_WRITE=restricted`. This is intentional: rolling the code back while restricted writes are on fails to deploy instead of silently widening writes to every board. To roll back, first set `JARC_FEATURE_API_WRITE=false` (and remove `JARC_API_WRITE_BOARD_IDS`), then redeploy the older commit. Old code (5e317fa) ignores `JARC_API_WRITE_BOARD_IDS` entirely: never set `JARC_FEATURE_API_WRITE=true` while a list is still set, and never roll the code back until the switch is off. Keep `JARC_FEATURE_CONNECT_BOARDS` off during a restricted test: linked (Connect) updates could reach other boards. An idempotent retry of a create is answered only after the board check passes, so removing a board from the list also refuses replays on it (`403 WRITE_BOARD_NOT_ALLOWED`).

Switching it on creates the `apiTokens` and `apiTokenAudit` collections and the `board_id` index on `records`.

**Rotating the keys** (`JARC_API_TOKEN_KEY`, `GOOGLE_DRIVE_TOKEN_KEY`) without breaking integrations:
1. Set `JARC_API_TOKEN_KEY` = a new key, `JARC_API_TOKEN_KEY_PREVIOUS` = the old one, and `EMPLOYEE_ID_KEY` = the old one (keeps profile IDs; leave it unset only to change them deliberately). For Drive: `GOOGLE_DRIVE_TOKEN_KEY` = new, `GOOGLE_DRIVE_TOKEN_KEY_PREVIOUS` = old. The startup log says `API token key: previous key accepted for re-hashing` / `Google Drive token key: previous key accepted for re-encryption` (never a value).
2. **Settle window:** for the first 10 minutes after a server starts, it accepts tokens and the Drive token on the previous key but does **not** rewrite them. The instance a deploy replaces may still be serving with only the old key, and it would refuse rewritten tokens (`401`) or fail to open the Drive token. After the window:
   - each token is re-hashed on its next use;
   - the Drive refresh token is re-encrypted on the next refresh, or at once with `node scripts/drive-token-reencrypt.js --apply` (dry run without `--apply`). Run `--apply` only once the previous deploy's instance has stopped.
3. `node scripts/api-token-key-status.js` (read-only) counts live tokens by the key their digest is stored under:
   - `current` and `previous` = stamped with that key's `digestKeyId`;
   - `legacy` = no `digestKeyId`. That means issued by code without key rotation (a03345c or earlier) and not re-hashed since. Usually such a token is on the OLD key. **But a token issued by a03345c while it ran with the NEW key (after a rollback) is also `legacy`, though it is on the new key and not at risk.** This code never stamps it, because it only re-hashes when the current key does *not* match. So `legacy` can stay above 0 for good after a rollback.
   - Remove the `_PREVIOUS` variables once `previous` is 0 and every remaining `legacy` token is either confirmed as working with the current key alone (its owner uses it with `_PREVIOUS` unset, or it was issued after the switch to the new key) or re-issued.
4. **Drive "Reconnect required" after a key mismatch heals itself:** a server that can't open the stored token marks it `needs_reconnect` with `GDRIVE_TOKEN_KEY_MISMATCH`. Examples: an overlapping old instance, or a rollback with the wrong key. This code clears that status on its next use, conditionally, if its own key(s) open the token. No reconnect is needed. A revoked grant (`GDRIVE_ACCESS_REVOKED`) is never cleared this way. The dry run reports `status` and `lastError` along with the key state.

**When the old key may be compromised** (security review of this change):
- **While `_PREVIOUS` is set, any token whose digest was made with the old key is re-hashed and survives the rotation.** That includes a token document an attacker inserted with database write access plus the old key. Without `_PREVIOUS`, replacing the key would kill such a document.
- So if database write credentials may have been exposed too:
  1. **Rotate the database credentials first.**
  2. Before setting `_PREVIOUS`, have every token owner confirm their live tokens (Developer Center lists name, created and last used), and revoke anything unknown.
  3. Or skip `_PREVIOUS` and re-issue all tokens.
- **Pinning `EMPLOYEE_ID_KEY` to the old key** keeps that key in use for profile IDs. Whoever holds it can link profile IDs to Entra object IDs and compute history cursors. That is a deliberate trade-off: stable IDs versus fully retiring the old key. **If the old key is known to have leaked, set a fresh random `EMPLOYEE_ID_KEY` instead.** Profile IDs, workspace references and history cursors then change once: profile links stop matching, and history entries stored with only a profile ID (`targetRef`) no longer appear under the person.

**During the deploy that sets or changes these keys:** don't issue or rotate API keys, and don't connect or reconnect Drive, until the previous instance has stopped (about 1 minute). Those writes always use the new key, so the old instance answers `401` for a new key, and a Drive connection made then is marked a mismatch by the old instance (healed afterwards).

**Rollback after a rotation** (to code without these variables, e.g. a03345c, which knows one key): **choose the key from the counts, not by habit.** Run `scripts/api-token-key-status.js` and the Drive dry run first.
- **Within or just after the settle window** (nothing re-hashed yet: `current` is about 0): use `JARC_API_TOKEN_KEY` = the **OLD** key, and set `GOOGLE_DRIVE_TOKEN_KEY` to whichever key the dry run reports. Changing to the NEW key there makes every existing token fail and changes profile IDs.
- **Once most tokens are re-hashed:** use `JARC_API_TOKEN_KEY` = the NEW key. Re-hashed tokens and tokens issued since then work; tokens not yet re-hashed fail with `401` until re-issued (or until this code with both keys runs again). `JARC_API_TOKEN_KEY` = the OLD key instead makes the re-hashed and newer tokens fail. Drive: use `GOOGLE_DRIVE_TOKEN_KEY` = whichever key the dry run reports as opening the stored token (NEW once re-encrypted). **That alone is not always enough under a03345c:** it has no self-healing. If any server refreshed with the wrong key, the status `needs_reconnect` stays under a03345c whatever key is set, because only a reconnect, or this code running again with a key that opens the token, sets it back. So check the dry run's `status` after a rollback. If it is `needs_reconnect` / `GDRIVE_TOKEN_KEY_MISMATCH`, either roll forward to this code (it heals on first use) or have a Drive administrator reconnect. Old code ignores `EMPLOYEE_ID_KEY` and derives profile IDs from `JARC_API_TOKEN_KEY`, so under it with the NEW key profile IDs, workspace references and history cursors change: profile links stop matching, and Access History entries stored with only a profile ID (`targetRef`, e.g. rejected attempts) no longer appear under that person. Entries with `targetUserId` are unaffected.

**Who may do what (self-service keys):**
- **Own keys, every eligible signed-in employee** (an active JARC user of the tenant, not blocked): list their own keys, view them, revoke them and see their activity (Developer → API Keys → *My keys*). Another person's key answers `404`.
- **Create and rotate keys:** the JARC API administrators, and people the Super Admin allowed in Account Management (“May create API keys”; needs Account Management at least `staged`). Anyone else gets `403 API_KEY_CREATION_NOT_PERMITTED`; the page says “Your account isn't permitted to create API keys. Ask the JARC Super Admin to allow it in Account Management.” Losing the permission stops new keys and rotation only; existing keys keep their normal per-request checks.
- **Administer everyone's keys:** only the JARC API administrators, the Microsoft Entra object IDs in `JARC_API_ADMIN_OIDS` (comma-separated GUIDs, at most 20), matched within `ENTRA_TENANT_ID` against the identity verified at sign-in (unset or empty means nobody). They see *All keys* and all key activity, the API Explorer, and revoke anyone's key, which records who did it. Admin-only routes answer `403 API_ADMIN_REQUIRED` to others. Being or ceasing to be an administrator never changes a person's own keys.
- `GET /api/v1/me/api-tokens/options` tells the page `canCreateKeys`, `isKeyAdmin`, `writeAvailable`, `writeReason` (text or `null`) and `write: { ratePerMinute, maxBodyBytes }`; list items carry `mine`, `scopes` and `access`. The server enforces every rule; the page only reflects it.
- Rotation (owner only) keeps the boards and scopes exactly; the old key keeps working for 24 hours unless another overlap is chosen (none, 1 hour, 24 hours or 7 days). Each owner may hold up to 25 active keys. Keys reach a board only with the owner's current read access (`VIEWER` and above; under open access, every shared workspace). `ACCESS_POLICY=development_shared`, `JARC_BETA_OPEN_EDITING`, workspace roles and the `JARC.Admin` app role don't make anyone an API administrator. The boards are always chosen explicitly, and a board created later is never added to an existing key.

**Viewing a key again** (`JARC_API_TOKEN_REVEAL_KEY`; `src/auth/api-token-seal.js`, `viewSecret` / `readSecret` in `src/services/api-token-service.js`):
- **What is stored.** Always the keyed digest, as before. While `JARC_API_TOKEN_REVEAL_KEY` is set, a key created or rotated from then on (board and Fabric keys) also gets `sealedSecret` in its own token document: `{ v, keyId, iv, tag, data }`, the full key encrypted with AES-256-GCM under the reveal key, a random IV per key, authenticated together with the document's `_id`, `publicId` and `ownerUserId` (a copy moved to another document, or a document whose owner field was changed, doesn't open). A new optional field only: no index, no migration, no change to any existing document.
- **Who can view.** Only the key's **own owner**, while they can sign in to JARC (an eligible owner), in *Connection details* (Fabric: the key's details): the full key, unmasked, every time it is opened. Nobody else: API administrators keep listing, activity and revoking for everyone's keys but get `403 API_KEY_OWNER_ONLY` for another person's key (Fabric oversight likewise; that refusal is audited as `token.secret_view_refused`, at most once per person and key in 10 minutes, kept 90 days); for everyone else another person's key stays `404` (not audited). Workspace roles, open access, `JARC.Admin` and the Super Admin grant nothing here. Managing a key is not using it. A Fabric key's owner must be a Fabric API administrator **and** an eligible JARC owner at that moment (active, this tenant, not blocked): ownership alone never bypasses account restrictions. A Fabric key's owner who is no longer a Fabric API administrator cannot view it. Blocking a person (Account Management) or suspending them (Employee Management) does **not** revoke their keys, so the encrypted copies stay at rest: while the person is blocked or suspended their keys are refused and nobody can view them, and on reinstatement the keys work and are viewable by their owner again; revoking the keys (or Employee Management *Revoke access*) deletes the copies.
- **Routes** (session, Origin and CSRF token as every change; `Cache-Control: no-store`, no `ETag`; 10 a minute per person, per server process): `POST /api/v1/me/api-tokens/:id/secret` and `POST /api/v1/fabric/api-tokens/:id/secret` (no body is read; `GET` and `HEAD` of these paths reach nothing) → `{ "available": true, "secret": "…" }` or `{ "available": false, "reason": "created_before_storage" | "not_configured" | "revoked" | "unreadable" }`. The list responses add `keysViewable: true` only while the setting is on.
- **Older keys can't be recovered.** A key created before the setting (or while it was unset) has only its one-way digest: it keeps working exactly as before and can never be shown (`created_before_storage`). Nothing rotates, replaces or revokes such keys; creating a new key or rotating is the owner's own choice.
- **Revoked and expired.** Revoking a key (by anyone, including Employee Management *Revoke* and a rotation that ends the old key at once) deletes its encrypted copy in the same update; a revoked key answers `revoked` and is never opened. An expired key that was not revoked stays viewable by its owner, labelled *Expired*: viewing changes nothing on the key (its expiry, use counters, digest and status are untouched), so it stays refused everywhere (`401 TOKEN_EXPIRED`). A key rotated **with** an overlap is not revoked (it expires when the overlap ends), so its copy stays viewable by its owner after that; to remove it, revoke the old key.
- **Audit.** Every view writes `token.secret_viewed` (who, which key, when; never the value) to the key audit, and all of them are kept. If that entry can't be written, the key isn't returned. API Activity reads views with a budget of their own (the newest 200, next to the newest 200 entries of every other kind, so views never push created, rotated or revoked entries out of the list) and shows views of the same key by the same person within an hour as one row, *Key viewed by its owner (N times; latest shown)*, at most 50 such rows. Refused views (`token.secret_view_refused`) have a budget of their own too (the newest 50), so they can't push those entries out either.
- **Never in clear.** The key is not in lists, details, options, activity, audit entries, logs, error messages or exports; every repository read except the owner's own view drops `sealedSecret`. In the browser it exists only as the value of the details field while it is open: not in storage, the address, the page's HTML text or a log.
- **Changing or removing the reveal key needs a separately reviewed migration plan.** This release has no tool that re-encrypts existing copies, so treat the reveal key as permanent once set. What the code does if it changes anyway (each case is covered by `tests/api-key-reveal.test.js`), and none of it ever ends a key, because using a key needs only its digest:
  - *Removed (unset):* answers become `not_configured`, new keys get no copy, stored copies stay as they are (viewable again only if the same key is set again).
  - *Replaced by a different key:* copies made under the old key answer `unreadable` (logged without values): HTTP 200, never an error page, never another value.
  - *Replaced, with the old key in `JARC_API_TOKEN_REVEAL_KEY_PREVIOUS`:* old copies stay viewable while it is set, new copies use the current key, and nothing is re-encrypted; once `_PREVIOUS` is removed the old copies are `unreadable`.
  - *A damaged or moved copy:* `unreadable`, as above.
- **What this changes about risk.** Before, the database plus `JARC_API_TOKEN_KEY` could not yield a working key. With the setting on, the database **plus `JARC_API_TOKEN_REVEAL_KEY`** yields every non-revoked key created since. Keep the reveal key only in the hosting platform's secret settings, never beside a database copy or backup, and treat its exposure as exposure of those keys (revoke or rotate them).
- **Rollback** to a release without this: the extra field is ignored (documents are read field by field); keys keep working; nothing is shown. A key revoked (or rotated without overlap) **by the older release** keeps its encrypted copy: the older release doesn't know the field. Running this release again does not sweep those copies at start-up. They are deleted when their **owner next lists their own keys** (opening *Developer → API Keys* or *Fabric Data → API Management*, or `GET /me/api-tokens` / `GET /fabric/api-tokens`: when the list read for them shows a revoked key of their own, one statement deletes the copies on all of that person's revoked keys, board and Fabric alike; a failure there is logged without values and never fails the list), and when anyone revokes that key again or its owner asks for it (`revoked`, no value). An administrator listing everyone's keys cleans only their own. So what remains at rest is the copy on a revoked key **whose owner never opens those pages again** (someone who has left, for example): ciphertext of a key that no longer works, readable only with the reveal key, until a cleanup that is approved separately. Removing all of them at once is that separate, approved database step (`$unset` of `sealedSecret` where `revokedAt` is set), not something this release does.

**What a token can do:** read the boards chosen for it (1 to 100, from one workspace or several), until its expiry: at most 5 calendar years after it was created (in UTC; a token created on 29 February may last until 28 February). Keys keep working whether or not their owner is an API administrator, until they expire or are revoked. Each request also checks the owner: if they are disabled, blocked or no longer a member, the token stops from the next request. An owner who stays a member with a lower role keeps read access through the token, and can still rotate it. Columns hidden on the board are returned, because hiding isn't a permission; JARC has no column-level permissions. Archived workspaces, boards and records need `includeArchived=true` (every read route except `/me`, which takes no query parameters). Every route refuses query parameters it doesn't list (`400 VALIDATION_ERROR`, for example an OData `$format`). `HEAD` works wherever `GET` does.

**Scopes:** `["read"]` (the default, and every token issued before writes existed: they are never upgraded) or `["read", "records.write"]` (*Read and write records*). `records.write` alone is invalid; Fabric tokens stay read-only. The token list, details and `/me` report `scopes` and `access: "read" | "read_write"`; The Create API key window offers *Read and write records* only when `writeAvailable` is true (otherwise it is shown disabled, with `writeReason`). Issuing a write key needs the flag on, an issuer allowed to create keys who can edit records (`MEMBER`) on every chosen board; otherwise `403 WRITE_NOT_PERMITTED`.

**Limits:** reads 120 requests a minute per token (`JARC_API_TOKEN_RATE_PER_MINUTE`); writes 30 a minute per token and 2 in flight; request bodies 32 KB; 30 failed authentications a minute per client address (then `429` without `Retry-After`); 15 s per database query. All counters are per server process (they restart with a deploy). No CORS.

Management, with a session and CSRF (own keys for everyone eligible; creation and rotation as above; everyone's keys for API administrators): `GET /api/v1/me/api-tokens`, `GET /api/v1/me/api-tokens/options`, `GET /api/v1/me/api-tokens/activity`, `POST /api/v1/me/api-tokens`, `POST /api/v1/me/api-tokens/:id/rotate`, `POST /api/v1/me/api-tokens/:id/revoke`, and `POST /api/v1/me/api-tokens/:id/secret` (the owner's own key only; see *Viewing a key again*).

Reading, with `Authorization: Bearer <token>` only: `GET /api/v1/external/` + `me`, `workspaces`, `workspaces/:id/boards`, `boards/:id`, `boards/:id/columns`, `boards/:id/columns/:columnId`, `boards/:id/columns/:columnId/values`, `boards/:id/groups`, `boards/:id/records` (with `?columns=a,b`), `boards/:id/records/:recordId/columns/:columnId`, `records/:id`, and `boards/:id/records/export`.

**Complete reads.** Every paged response has `pagination.complete` (`= !hasMore`: true only on the last page; a page with `hasMore: true` and no `nextCursor` can't be continued and must be treated as incomplete). `GET boards/:id/records/export` (same token, scopes, board scope and column rules as `/records`; query `columns, groupId, includeArchived, updatedSince, cursor`, no `limit`) streams every record as `application/x-ndjson`: `{"type":"start",…}`, `{"type":"record","record":{…}}`, `{"type":"checkpoint","cursor":"…","count":N}` after each batch, and `{"type":"end","complete":true,"count":N}` — the **only** proof of completeness. A response the server stops early (10-minute limit, shutdown, error) ends with `{"type":"end","complete":false,"reason":"…","cursor":"…"}`; a response without an end line (dropped) is partial too: continue with `?cursor=` the last checkpoint and de-duplicate by record id. One export per token at a time (`429 EXPORT_IN_PROGRESS` + `Retry-After`), 4 in the process; an export counts once against the rate limit.

**Docs: export first.** Every consumer-facing surface (Developer → Documentation, Create API key → *Connect an application*, Copy all endpoints, the API Explorer note) presents the export with no dates as the **primary** way to read a board, and paging through `/records` as **Advanced** (for tools that can't stream). Total data and limits are stated apart: the export returns every authorized record (archived too with `includeArchived=true`); the limits only shape requests — page size (`/records` 100 by default, 500 at most: `PAGE` in `routes/external-api.js`), request rate (120 a minute per token, `RATE` / `JARC_API_TOKEN_RATE_PER_MINUTE`; one export per token, `EXPORT_DEFAULTS` in `routes/board-export.js`) and response duration (10 minutes, then `complete:false` + `cursor`; the client continues). A `/records` page with `pagination.complete: true`, or a filtered export, is never described as all data. The examples (`ApiTokenDocs.examples`): **Primary** — Node.js, Python and Power BI on the export; each follows `complete:false` cursors, de-duplicates by id, retries 429/503 after `Retry-After`, and treats a missing `{"type":"end","complete":true}` line as a failure (thrown error / exit code 1; at most two retries from the last checkpoint). **Quick check** — cURL saves one export response and exits 1 without the complete end line; it doesn't continue, retry or de-duplicate. **Advanced** — Node.js page by page, Power Automate (Do until Count raised: the default 60 rounds is 30,000 records; its retry policy can't read `Retry-After`, so it waits a fixed minute), n8n (Retry On Fail waits at most 5 s, so a 60-second Wait node on the error output covers `Retry-After`), Apps Script (continues across runs) and Postman (one page per request); each fails unless the paged query finished. `tests/api-docs-node-example.test.js` (stubs) and `tests/api-docs-examples-real.test.js` (the Node.js and Python scripts against the real app, including a cut-off stream that must exit non-zero) run them.

**Writing records** (tokens with `records.write`, `Content-Type: application/json`, body ≤ 32 KB, one record per request):
- `POST /api/v1/external/boards/:boardId/records` with header `Idempotency-Key` (required; 1–128 of `[A-Za-z0-9._:-]`) and body `{ "groupId"?: "<the group's id from GET boards/:id/groups, e.g. grp_…>", "values": { "<columnKey>": value } }` → `201 { "record" }`. The same key with the same body within 24 hours (per token) → `200`, the same body, `Idempotency-Replayed: true`, and no second record. Same key, different body or board → `409 IDEMPOTENCY_KEY_REUSED`; first attempt still running (pending, no record, its 30-second lease running) → `409 IDEMPOTENCY_IN_PROGRESS` with `Retry-After: 2` (retry the same request with the same key; never a new key). After authorization, an existing reservation is answered before the values are checked against the board as it is now: a pending one whose record exists is completed and replayed (`200`), an expired lease is taken over and the values checked then (a `400` there keeps the reservation: the earlier attempt may still write its record under it). A first attempt refused with a `4xx` releases its key (only the request that reserved it, only while nobody took it over); one key never maps to two record IDs.
- `PATCH /api/v1/external/records/:recordId` with `{ "expectedVersion": <int>, "values": { … } }` → `200 { "record" }`; a stale version → `409 VERSION_CONFLICT` with `details.currentVersion` (re-read, then decide).
- `POST /api/v1/external/records/:recordId/archive` with `{ "expectedVersion": <int> }` → `200 { "record" }` (`archived: true`); already archived → `409 ALREADY_ARCHIVED`.
- Column conversions (G4, only while `JARC_FEATURE_COLUMN_CONVERSION=true` lets one run): a create or update naming a column that is being converted → `409 COLUMN_CONVERTING` (`details.columns`; nothing written; retry when it finishes); other columns and archive are unaffected. A column that changed type (or whose conversion started or finished) between the check and the write → `409 COLUMN_CHANGED` (`details.columns` when known; nothing written; re-read the columns, then retry). For both, a create is retried with the **same `Idempotency-Key` and the same body**; if the values must change, that is a new request with a **new key**, following the `IDEMPOTENCY_KEY_REUSED` guidance (reconcile first if an earlier attempt may have created the record): after a takeover the key's reservation is kept, so the same key with another body answers `409 IDEMPOTENCY_KEY_REUSED`. When the converting column has a default and the job has already noted as many new records as it can take (`pendingDefaults` full), creates that leave the column out get `COLUMN_CHANGED` until the conversion finishes; the same retry succeeds only after that. A stale `expectedVersion` is still `409 VERSION_CONFLICT` with `details.currentVersion`, unchanged. Before this contract (owner decision: included in the local R5 candidate, not yet deployed) `COLUMN_CHANGED` cases answered `409 VERSION_CONFLICT`, also on creates. A version moved only by a conversion of *other* columns is still accepted.
- Never: delete, columns/groups/boards, comments, files, positions, batches. Unknown body fields → `400`. Values are validated like a session edit: People only `user:<id>` of existing users; status/dropdown labels must already exist; files, Mirror, formula/automatic and Connect (while Connect is off) → `400 UNSUPPORTED_COLUMN`.
- Each write is authorized against the owner's **current** permission on the board (`MEMBER` and writable), as for a signed-in employee, uses the same record service, activity history (owner as actor, *via API key &lt;name&gt;*) and live updates. Other methods → `405`.
- Checks on every request: the key is not expired or revoked and its owner is active in JARC; for a write, also that the owner can still edit records on that board (reads are unaffected).
- **Offboarding:** Disabling someone in Microsoft Entra does not by itself stop their JARC API keys. When someone leaves, also block or suspend them in JARC (Account Management or Employee Management → Manage access) or revoke their keys; each of these stops the keys on their next request.
- Errors are `{ "error": { "code", "message", "details"? } }`: `400 VALIDATION_ERROR / UNSUPPORTED_COLUMN / IDEMPOTENCY_KEY_REQUIRED / TOKEN_IN_QUERY`, `401` (as for reads), `403 INSUFFICIENT_SCOPE` (a read token writing) / `WRITE_NOT_PERMITTED / WRITE_DISABLED`, `404 NOT_FOUND` (outside the token = missing), `405 METHOD_NOT_ALLOWED`, `409` as above, `413 PAYLOAD_TOO_LARGE`, `415 UNSUPPORTED_MEDIA_TYPE`, `429 RATE_LIMITED` (+`Retry-After`), `503 SERVICE_UNAVAILABLE`. Management routes add `403 API_KEY_CREATION_NOT_PERMITTED` (create/rotate) and `403 API_ADMIN_REQUIRED` (admin-only views).
- Clients retry on network errors, `429`, `503` and `409 IDEMPOTENCY_IN_PROGRESS` with the **same** `Idempotency-Key` (never switching keys); Developer → Documentation has a tested Node.js example (`tests/api-docs-node-example.test.js`).
- **24-hour boundary:** the guarantee lasts 24 hours from the key's FIRST use (the reservation's `expiresAt`, removed by the TTL index; a takeover doesn't extend it). Within it, a retry with the same key and body never creates a second record: it gets the original result (`200` replay), `409 IDEMPOTENCY_IN_PROGRESS` + `Retry-After`, or `409 IDEMPOTENCY_KEY_REUSED` (another body or board). After it the key is forgotten: the same key acts like a new key and CAN create a second record, and a reservation can expire while a very slow request is still running at the 24-hour mark. Safe recovery, as documented: retry with the SAME key only while confidently inside the 24 hours (the client records the key's first-use time; the Node example keeps a bounded retry budget). After 24 h, or when the first-use time is uncertain, the client sends NO further create, not even with the same key, until it has reconciled the original outcome. To reconcile it looks for the record: the records list has no filter by value (only `limit`, `cursor`, `groupId`, `includeArchived`, `updatedSince`, `columns`), so it lists and compares: `GET …/boards/:boardId/records?columns=<reference column>&includeArchived=true&updatedSince=<just before the first attempt>`, every page, against a client-chosen reference kept in one of the record's own columns. That reference helps locate a record; JARC does not enforce its uniqueness. An incomplete or failed lookup (error, timeout, pages not all read, a request possibly still in flight) never leads to another create automatically: the outcome stays unknown and a person or the caller's own system decides. Even a complete lookup that finds nothing is a decision for the caller, not an automatic create. The Node example's `createRecord` throws `RECONCILIATION_REQUIRED` (first-use time unknown or near 24 h), and `findByReference` returns `found` / `not_found` (every page read) / `inconclusive`; neither ever creates again.

**Board and column IDs:** a board's API ID is its existing ID, and a column's is its existing `key`, unique on its board. Neither changes when something is renamed, reordered, hidden or moved, or when a column's type changes, so existing boards need no migration. IDs are identifiers, not secrets. Deleting a column records its key on the board (`retiredColumns`), and that key can't go to another column; undo may restore the same column, with the same type, within 24 hours. Columns deleted before this existed left no record, but JARC generates a random key for each new column, so they can only be reused by a direct API call that names the old key.

**Record IDs:** a record's permanent ID is its existing `_id` (no migration, no second ID field). Boards on the server show it as a read-only **Record ID** column (not "Item ID", because imported and migrated boards can have their own *Item ID* business column, such as monday.com item numbers or codes like BH-112…, which stay ordinary columns). The row menu offers **Copy Record ID** and **API Information** (`GET /api/v1/external/records/:id`). It doesn't change on rename, edit, group move or reorder, and a deleted record's ID is never reused. **Moving a record to another board creates a new Record ID**: the move is a delete and a create. Sorting and exact search use the reserved key `__record_id` in `orderBy` and filters (`{ key: "__record_id", cmp: "in", values: [ids] }`); no column may use that key.

**Link, Email and Phone values** (`src/validation/record-values.js`). Every new write into a column of these types is checked on the server: record create, update and batches, form submissions, spreadsheet imports into an existing board and monday.com imports. Text and every other column type are not checked. A refusal is `400 VALIDATION_ERROR` with `details: { field, reason }` and a message naming the column; the value is never repeated in the message, the details or the log.
- **Link:** `http://` or `https://` URLs, also `mailto:` and `tel:`, or text without a scheme (`www.example.com` is stored as typed and isn't clickable until it has `https://`). Any other scheme is refused (`javascript:`, `data:`, `vbscript:`, `file:`, `blob:`, `about:`, `ftp:`, …), including when it is disguised by case, leading spaces, tabs, new lines or other control characters, HTML entities, percent-encoding or full-width letters. Control and invisible characters are refused anywhere. At most 2,048 characters.
- **Email:** one address (`name@example.com`); a `mailto:` prefix is removed. **Phone:** digits, a leading `+`, spaces, `( ) - .` and an optional extension (`x 12`, `ext. 12`, `#12`); a `tel:` prefix is removed. Surrounding spaces are trimmed for all three.
- **Values stored before this rule are never changed or deleted.** They read back exactly as stored (the session API also lists such cells in `unsafeValues` where a route passes the board), and the app opens only `http`, `https`, `mailto` and `tel` links. Saving one again, even unchanged, is refused: replace or clear it. Other columns of the same edit are unaffected.
- **Token API:** values are returned exactly as stored, as before; the API builds no URL or link field from them. A **Connect** cell (record IDs of another board) is returned only when the linked board is one of the token's boards in a workspace its owner can read; otherwise the value is `null` and the record lists the column's ID (`columnId`, the column key) in `restricted` (a single cell has `restricted: true`), with no IDs and no count. A **Mirror** cell is worked out in JARC when it is shown and is never returned by the token API or the API Explorer: its value is always `null` (no stored placeholder), and it is not listed in `restricted`.

Full usage, with Power BI, Power Automate, n8n, JavaScript and cURL examples, is in JARC under **Developer → Documentation** (profile menu). **Developer → Boards & Columns** lists every board's and column's API ID and address, the board and column menus have **API Information**, and the API Explorer previews responses through the person's own session (`GET /api/v1/me/api-explorer/boards/:boardId`). Tokens belong on a server, in an environment variable set by the hosting platform or a secret manager, never in browser or frontend code, public JavaScript, a URL or source control.

## Fabric Data (read-only sales and inventory data)

Seven datasets from a **separate** MongoDB (Microsoft Fabric's), read only (`src/fabric/`): `issuance` (`FactIssuance`; see **Issuance** below), `sales` (the `FactSales` collection), `inventory` (`FactInventory`), `customerLedger` (`FactDetailedCustLedgerEntry`; only for `FABRIC_CUSTOMER_LEDGER_READER_OIDS`; through an API token only with the explicit scope `fabric.customerLedger.read`, which existing tokens never gain; `Posting_Group` "EMPLOYEE" rows never returned to anyone), `salesOrders` (`FactSalesOrders`; see **Sales Orders** below), `receivingReport` (`FactReceivingReport`; see **Receiving Report** below) and `purchaseOrders` (`FactPurchaseOrders`, one row per purchase-order line, read directly and never copied into boards; every Fabric reader reads it, prices and amounts included; cancelled orders and lines are included and labelled by `Status` / `Cancelled`; its sensitive fields — vendor contacts, staff logins and, until confirmed as business locations, vendor addresses — need `FABRIC_PURCHASE_ORDERS_SENSITIVE_OIDS`; through an API token only with the explicit scope `fabric.purchaseOrders.read`, which existing tokens never gain: they get `403 INSUFFICIENT_SCOPE` there). The names are a constant allow-list in `src/fabric/datasets.js`; no other collection in that database is ever named, listed, counted, queried or returned, and none is used for sign-in or permissions (those stay with Microsoft Entra ID and the OID lists below). Nothing lists collections. Each dataset returns only its verified fields, in the source's order (fields added upstream later are never returned). It is off in every environment until switched on. While off, none of the `FABRIC_*` variables are checked (they may be set), its paths don't exist, `/api/v1/features` doesn't mention it and no database client is created.

| Variable | Values | Effect |
|---|---|---|
| `JARC_FEATURE_FABRIC_DATA` | `true` or `false`, default off | Needs `AUTH_MODE=entra`. |
| `FABRIC_MONGODB_URI` | Required when on. `mongodb://` or `mongodb+srv://` | A secret: never logged or returned. Must not be `MONGODB_URI` or share a host with it, and may not name another database in its path. The login must have **only** the `read` role on the Fabric database: on first connect JARC checks `connectionStatus`, and any other role or action switches Fabric Data off (`FABRIC_UNSAFE_CREDENTIALS`) until the server restarts. |
| `FABRIC_MONGODB_DB_NAME` | Required when on. Letters, digits, `_`, `-` (at most 64) | Never `jarc_database` (or `MONGODB_DB_NAME`). Use the name exactly as it exists on the Fabric cluster. |
| `FABRIC_DATA_READER_OIDS` | Entra object IDs (GUIDs; commas, semicolons or spaces), at most 50 | Who may read Fabric Data (both datasets), within `ENTRA_TENANT_ID`. Empty: nobody. `JARC.Admin`, open access, beta open editing and workspace roles grant nothing here. |
| `FABRIC_DATA_COST_READER_OIDS` | GUIDs, at most 50; each must also be a reader | (Name kept for compatibility.) Who also sees the **sensitive financial and inventory fields**: sales `landed_cost`, and `Text`, `Custom`, `custom_1` and `Custom.2` until their business meaning is confirmed; inventory `Cost_Amount_Expected`, `Cost_Amount_Actual`, `Cost_Amount_Non_Invtbl`, their `_ACY` versions, `landed_cost`, `distributors_price` and `trade_price` (and, in the invoice views, cost, profit and margin). For everyone else they are never projected or returned, are left out of `/schema`, and naming one is refused exactly like a field that doesn't exist. `Sales_Amount_*` are not sensitive. |
| `FABRIC_API_ADMIN_OIDS` | GUIDs, at most 20; each must also be a reader | Who may issue and revoke Fabric API tokens (also needs `JARC_FEATURE_API_TOKENS=true`). |
| `FABRIC_CUSTOMER_LEDGER_READER_OIDS` | GUIDs, at most 50; each must also be a reader | Who may read the **customer ledger** (`customerLedger`). Being a Fabric reader is not enough. Empty or unset: nobody (the tab, `/status`, `/features`, saved filters and System Health detail leave it out, and its paths answer 404 as if it did not exist). Fabric API tokens read it only with the explicit scope `fabric.customerLedger.read`: issuing it requires the holder to be on this list, and every request re-checks that the token's owner still is (otherwise 403/404). Tokens without the scope get 404, as before. |
| `FABRIC_CUSTOMER_LEDGER_SENSITIVE_OIDS` | GUIDs, at most 50; each must also be a customer ledger reader | Who also sees the customer ledger's sensitive fields (`User_ID`, Business Central user logins). `FABRIC_DATA_COST_READER_OIDS` does **not** grant them. Through a token only with the separate scope `fabric.customerLedger.sensitive.read` AND the owner on this list; `fabric.sensitive.read` never unlocks them. Empty or unset: nobody. |
| `FABRIC_PURCHASE_ORDERS_SENSITIVE_OIDS` | GUIDs, at most 50; each must also be a reader | Who also sees the **Purchase Orders sensitive fields** (`purchaseOrders.sensitive` in `src/fabric/datasets.js`: vendor, pay-to and delivery contact names, emails, phones and contact numbers; `Assigned_User_ID` and `Purchaser_Code`; vendor and pay-to street addresses, kept sensitive until confirmed as business locations; and the free-text `Your_Reference`, sensitive until classified: 25 fields). `FABRIC_DATA_COST_READER_OIDS` and the customer ledger lists do **not** grant them. For everyone else they are never projected or returned, are left out of `/schema`, and naming one is refused exactly like a field that doesn't exist; nobody can search, filter or sort by them. Through a token only with the separate scope `fabric.purchaseOrders.sensitive.read` (issued only together with `fabric.purchaseOrders.read`) AND the owner on this list at every request; `fabric.sensitive.read` never unlocks them. Empty or unset: nobody. |
| `FABRIC_RECEIVING_REPORT_SENSITIVE_OIDS` | GUIDs, at most 50; each must also be a reader | Who also sees the **Receiving Report sensitive field** (`Assigned_User_ID`, a staff login). No other list grants it: not `FABRIC_DATA_COST_READER_OIDS`, not the customer ledger lists and not `FABRIC_PURCHASE_ORDERS_SENSITIVE_OIDS` (which guards a field of the same name in Purchase Orders only); and this list grants no other dataset's sensitive fields. For everyone else the field is never projected or returned, is left out of `/schema`, and naming it is refused exactly like a field that doesn't exist; nobody can search, filter or sort by it. Through a token only with the separate scope `fabric.receivingReport.sensitive.read` (issued only together with `fabric.receivingReport.read`) AND the owner on this list at every request. Empty or unset: nobody. |
| `FABRIC_ISSUANCE_SENSITIVE_OIDS` | GUIDs, at most 50; each must also be a reader | Who also sees the **Issuance sensitive fields** (`REASON_FOR_ISSUANCE` and `REMARKS`, free text; `Column22`, not yet classified by the data owner and held as sensitive until it is). No other list grants them (not `FABRIC_DATA_COST_READER_OIDS`, not the customer ledger, Purchase Orders or Receiving Report lists), and this list grants no other dataset's sensitive fields. For everyone else the fields are never projected or returned, are left out of `/schema`, and naming one is refused exactly like a field that doesn't exist; nobody can search by them. Through a token only with the separate scope `fabric.issuance.sensitive.read` (issued only together with `fabric.issuance.read`) AND the owner on this list at every request. Empty or unset: nobody (the list starts empty). |
| `FABRIC_API_RATE_PER_MINUTE` | 1 to 600, default 60 | Requests per minute for each Fabric API token. |
| `FABRIC_QUERY_TIME_MS` | 1000 to 30000, default 8000 | `maxTimeMS` of every Fabric query (a timeout is `503 FABRIC_TIMEOUT`). The driver also drops a socket silent for this + 2 s (`503 FABRIC_TIMEOUT`). |
| `FABRIC_POOL_SIZE` | 1 to 10, default 5 | Connections to the Fabric database. At most this − 1 (at least 1) Fabric operations run at once in the process; others wait up to 1 s, and each person or token may have at most 3 Fabric requests running. Beyond that: `503 FABRIC_BUSY` with `Retry-After`. A request waiting over 2 s for a pooled connection is also `FABRIC_BUSY`. |
| `FABRIC_MAX_WINDOW_ROWS` | 1000 to 200000, default 50000 | The most source rows one invoice list may group, and the most rows a records request with `q` or any filter other than `company` may look through (counted with the query's index over its date window and company; `422 FABRIC_RANGE_TOO_LARGE` above it). |
| `FABRIC_UNINDEXED_SCAN_MAX` | 0 to 50000, default 20000 | **Small-collection mode:** a dataset with at most this many documents (`estimatedDocumentCount`, from metadata, re-read right before every unindexed query) may be read without its index — still with `maxTimeMS`, an inclusion projection and a limit, sorted in memory over the projected fields only. Above it, a missing index is `503 FABRIC_INDEX_REQUIRED`. `0`: never without an index. (Today FactInventory, about 5,700 documents, is in this mode; FactSales is not.) |
| `FABRIC_INVOICE_VIEWS` | `true` or `false`, default `false` | Mounts the v1 invoice endpoints (`/invoices…`, grouping, totals, cost KPIs) on the **session** API until their business semantics are approved. Never under `/external/fabric`. |

**The Fabric database login (Atlas → Database Access):** give it the built-in role `read` on the Fabric database itself (Specific Privileges → `read@<FABRIC_MONGODB_DB_NAME>`). Atlas's "Only read any database" (`readAnyDatabase`), `readWrite`, `atlasAdmin`, custom roles and any second role are all refused as unsafe. The check runs once per process, on the first Fabric request: after changing the login's roles (either way), restart JARC.

The connection is made on the first Fabric request, apart from JARC's (its own pool, `secondaryPreferred`, no retryable writes), and is never part of `/api/v1/health/ready`: JARC starts and stays ready whether Fabric is reachable or not.

**Indexes:** JARC's reader can't create them. A query uses the index for its sort (`hint`); without it, a dataset above `FABRIC_UNINDEXED_SCAN_MAX` answers `503 FABRIC_INDEX_REQUIRED` before any query is sent, and `GET /api/v1/fabric/status` lists what's missing. The data owner creates (Atlas → Collections → … → Indexes; if the pipeline drops and reloads a collection, it must recreate them):

- FactSales `fabric_invoice_date`: `{ invoice_date: -1, Company: 1, invoice_id: 1, _id: 1 }` — sales records (exactly this one or its reverse) and the invoice list.
- FactSales `fabric_invoice_detail`: `{ Company: 1, invoice_id: 1, Line_No: 1, _id: 1 }` — the invoice views only (an invoice, its lines and a line).
- FactInventory `fabric_inventory_date`: `{ Posting_Date: -1, Company: 1, Entry_No: 1, _id: 1 }` — inventory records sorted by date.
- FactInventory `fabric_inventory_entry`: `{ Company: 1, Entry_No: 1, _id: 1 }` — inventory records sorted by entry number. Because this index isn't led by the date, `sort=entryNo` always needs `company` (`~` for none) and refuses `dateFrom` / `dateTo` (400): it lists one company in entry order (`/schema` says so per sort: `requiresCompany`, `dateRange`).
- FactDetailedCustLedgerEntry and FactPurchaseOrders: the names and keys are in `indexes` of each dataset in `src/fabric/datasets.js`. Purchase orders: `fabric_purchaseorders_date`: `{ Order_Date: -1, Company: 1, Document_No: 1, Line_No: 1, _id: 1 }` — **required to serve data** (the collection is above `FABRIC_UNINDEXED_SCAN_MAX`: until it exists record lists, value lists and exports answer `503 FABRIC_INDEX_REQUIRED`; `/schema` (no query) and one record opened by its id (`/records/:id`, read through the `_id` index) still answer) — and `fabric_purchaseorders_doc`: `{ Company: 1, Document_No: 1, Line_No: 1, _id: 1 }` — for `sort=docNo` (one company, no dates). **Both are needed for a healthy status**: with only the date index the data is served and only `sort=docNo` answers 503, but System Health still reports Purchase Orders as `index_missing` and Fabric Data as degraded for everyone, because one of the dataset's sorts has no index. Create both before release.
- FactSalesOrders `fabric_salesorders_date`: `{ so_posting_date: -1, company: 1, so_order_id: 1, _id: 1 }` — **required to serve data** (the collection is far above `FABRIC_UNINDEXED_SCAN_MAX`: until it exists record lists, value lists and exports answer `503 FABRIC_INDEX_REQUIRED`; `/schema` and one record opened by its id still answer) — and `fabric_salesorders_order`: `{ company: 1, so_order_id: 1, _id: 1 }` — for `sort=orderNo` (one company, no dates: an order's lines together). **Both are needed for a healthy status**, exactly as for Purchase Orders. The field names are case-sensitive (`company` is lowercase in this collection). The data owner creates them; JARC never does.
- FactReceivingReport `fabric_receivingreport_date`: `{ Posting_Date: -1, Company: 1, No: 1, _id: 1 }` — records sorted by date, value lists and exports — and `fabric_receivingreport_no`: `{ Company: 1, No: 1, _id: 1 }` — for `sort=no` (one company, no dates). **With both present the dataset runs in indexed mode** (a list has a date window, `sort=no` needs a company, an arbitrary `orderBy` is refused). The collection is under `FABRIC_UNINDEXED_SCAN_MAX`, so if the indexes are ever missing (an upstream reload can drop them) it falls back to small-collection mode with only `_id_`, and System Health reports it as `small_mode` with Fabric Data healthy (both indexes listed as not present). They are required whenever the collection's document estimate exceeds `FABRIC_UNINDEXED_SCAN_MAX` (or that setting is lowered below it): without them lists, value lists and exports then answer `503 FABRIC_INDEX_REQUIRED` and Fabric Data is degraded until **both** exist. The data owner creates them, JARC never does.

**Receiving Report** (`receivingReport`, `FactReceivingReport`): one row per receiving **document**, read directly and never copied into boards. Every Fabric reader reads it, the vendor name included.

- **Record key.** `Company` + `No` names one document (verified unique at discovery); every sort still ends in `_id`, so paging and exports return each source row exactly once even if that ever stops being true.
- **Sensitive field.** `Assigned_User_ID` only, under the dataset's own list `FABRIC_RECEIVING_REPORT_SENSITIVE_OIDS` (see the table above); no inheritance in either direction.
- **Fields.** 11 of the source's 14 are served. `Zone_Code`, `Bin_Code` (blank on every row) and `ETag` (null on every row) are not served and are refused like unknown names; `No_Series` (one value today) is served, outside the initial table view. `Document_Status` is a single space on most rows in the source: the `status` filter matches it as sent, and value lists report it as blank.
- **Blank dates.** `Assignment_Date` is Business Central's blank date (`0001-01-01`) on almost every row: returned as `null`, shown as a dash, never as a year-1 date. A blank `Posting_Date` (none today) would be shown blank and never reported as `earliestDate`.
- **Freshness.** The source provides **no "loaded on" value**, so JARC states none. `/status` reports `latestDate` (the newest posting date the source holds) and `latestDateNotAfterToday`; the app shows "Latest posting date in the source (a business date, not a load time)". The source can be behind today: that date says how far the data reaches, not when it was loaded.
- **Mode and date window.** With its indexes present the dataset runs in indexed mode: the default window is the 30 days ending at the latest posting date that is not after today, explicit windows are at most 92 days, `sort=no` needs `company` and refuses dates, and an `orderBy` other than the indexed orders is refused. Only when the indexes are missing and the collection is under the scan limit does it fall back to small-collection mode, where a list needs no dates: without `dateFrom` / `dateTo` it pages through the whole collection, newest posting date first (`window.all: true`).
- **Complete export.** `GET /receivingReport/export` with no dates returns every document: every dated partition, future-dated rows included, then the rows without a date; complete only with the final `{"type":"end","complete":true}` line. It also works in the small-collection fallback without any index.
- **Tokens.** Only the explicit scope `fabric.receivingReport.read` reads it; existing keys never gain it, no other scope includes it (`403 INSUFFICIENT_SCOPE`) and the key form never pre-ticks it or its sensitive box.
- Filters `status`, `no`, `whseReceiptNo`, `locationCode`; sorts `date`, `no`; every source field and why it is or isn't served: `Fabric-Data-Plan/phase11-issuance-receiving/02-FIELD-ACCESS-MATRIX-RECEIVING.md`.

**Issuance** (`issuance`, `FactIssuance`): one row per source row **that carries a value**, read directly and never copied into boards. Every Fabric reader reads it, prices, cost, the customer name and number included.

- **Row rule.** Most rows of the source collection are empty in every field. A row is in the dataset when at least one of its 23 served fields holds a value; a zero, `false` and an empty string **are** values, only null or a missing field is not. A row that fails the rule is never returned, counted, listed in a value list, exported or opened by its id (`404`). The rule is one fixed expression (`ISSUANCE_ROW_RULE` in `src/fabric/datasets.js`: an `$or` of 23 `$type` tests, one per served field in the source's order) and **every** Issuance query carries exactly that expression. It tests only whether the sensitive fields hold a value, never what the value is.
- **Three counts.** `/status` → `datasets.issuance.rowCounts`: `raw` (the collection's rows, from collection metadata, flagged `rawIsEstimate: true`; never a scan of the collection), `included` (the rows the rule serves) and `excluded` (the difference). They are reported separately and never merged into one "total". A number that can't be read is `null`, never a guess: in particular, when the metadata estimate is below the included count (stale metadata, or a load in progress) `excluded` is `null` while `raw` and `included` are still reported as read; it is never shown as a silent 0. The included count, and some windowed reads, fetch each included document rather than answering from index keys alone: fine at today's included-row volume, to be revisited if the included rows grow by an order of magnitude.
- **No row key.** Nothing in the source identifies a row: a slip has several lines, the slip number is missing on many rows, and fully identical rows exist. Rows are never deduplicated or merged; a row is identified by its `_id` (the record's `id`), which the source replaces whenever it reloads the collection. `recordKey` (`COMPANY` + `ISSUANCE_SLIP_#_/_AR_#`) only names the slip and is declared not unique.
- **Dates and labels.** Every record carries `dateStatus`: `dated` (a real issuance date), `undated` (a fragment with values and no date; included, and labelled) or `placeholder` (the source holds the spreadsheet zero date, before 1900, instead of a date: the date is returned as `null`, never shown as a year and never reported as `earliestDate`; label it "unknown date"). `EXPIRY` is blanked the same way.
- **Field names are the source's own**, and several contain `#`, `/` or `'` (for example `ISSUANCE_SLIP_#_/_AR_#`, `SERIAL/LOT`, `DISTRIBUTOR'S_PRICE`). Nothing is renamed or aliased: copy the names from `/issuance/schema` and URL-encode them in `fields=`, `searchField=`, `orderBy=` and `/values`.
- **Sensitive fields.** `REASON_FOR_ISSUANCE`, `REMARKS` and `Column22`, under the dataset's own list `FABRIC_ISSUANCE_SENSITIVE_OIDS` (see the table above); no inheritance in either direction. **Known presence oracle (inherent to the row rule):** because those three fields are part of the rule, a reader without sensitive access who receives a row whose 20 ordinary fields are all null can infer that at least one of the three sensitive fields holds something. Only that a value exists is inferable, never the value or which field.
- **A field that is not served.** The source has a 24th field whose name ends in a dot (`BC_DOCUMENT_NO.`). MongoDB cannot filter, sort or index on such a name with ordinary operators, so it is outside the row rule and is never returned. **It does hold real values on some rows, and those values are not exposed**: not in lists, record views, the API or exports. Every row that is in the dataset today is still returned, because each row holding a value there is included through its other fields; only this one field's content is missing from it. **This is not complete field coverage of the source.** **Limitation:** a future row whose only content is this field would be excluded from the dataset. Exposing the field under a safe name is a separate follow-up that needs classification, tests and independent review; it is not part of this release. There is **no automatic monitoring** of this: the check is manual, run after a source load at the data owner's request, and reports counts only (see the field matrix).
- **Index.** One index, and it is a **partial** index: `fabric_issuance_date`, keys `{ DATE_OF_ISSUANCE_SLIP: -1, COMPANY: 1, _id: 1 }`, `partialFilterExpression` exactly the row rule, no other options. JARC recognises it only when the keys **and** the expression match exactly; a plain index with the same keys is not accepted for this dataset, an index with a different expression is not accepted, and no other dataset accepts any partial index. The collection is far above `FABRIC_UNINDEXED_SCAN_MAX`, so until the data owner creates that index, record lists, value lists and exports answer `503 FABRIC_INDEX_REQUIRED` (`/schema` still answers) and System Health reports `index_missing`. JARC never creates it. On a local MongoDB 8.0.12 with synthetic rows the index definition was accepted and every Issuance query shape used it under its hint; that is not the live cluster. **Release prerequisite (still open):** after the owner creates it, a read-only `explain` of the actual Issuance queries on the live source must show the planner using it.
- **Freshness.** The source provides no "loaded on" value, so JARC states none. `/status` reports `latestDate` (the newest issuance date the source holds, a business date, not a load time) and `latestDateNotAfterToday`, where the default 30-day window ends. Explicit windows are at most 92 days.
- **Complete export.** `GET /issuance/export` with no dates returns every included row exactly once: the dated partitions (placeholder-date rows are in the oldest one, whose partition line shows the stored pre-1900 date while the records show `null`), then the undated rows; complete only with the final `{"type":"end","complete":true}` line.
- **Tokens.** Only the explicit scope `fabric.issuance.read` reads it; existing keys never gain it, no other scope includes it (`403 INSUFFICIENT_SCOPE`) and the key form never pre-ticks it or its sensitive box.
- Filters `company`, `itemId`, `customerId`, `warehouse`, `division`, `productCategory`; sort `date`; every source field and why it is or isn't served: `Fabric-Data-Plan/phase11-issuance-receiving/02-FIELD-ACCESS-MATRIX-ISSUANCE.md`.

**Sales Orders** (`salesOrders`, `FactSalesOrders`): one row per sales-order **line**, with the order's header repeated on it, read directly and never copied into boards. Every Fabric reader reads it, customer names and numbers, selling prices and amounts included; it has **no sensitive fields**, so there is no sensitive list and no sensitive scope for it. `sales` (posted invoices, `FactSales`) is a different dataset and is unchanged.

- **Row identity.** The source has no line number and no unique business key. `company` + `so_order_id` names the **order**, never a line: an order can have very many lines, and many rows are identical but for `_id`. The only row identifier is the source `_id`, returned as the record `id`: it is what `/records/:id` (session and token) looks up, what ends every sort (so pages and exports return each source row exactly once), and what an export client de-duplicates resent rows by. Identical-looking rows are never merged or removed. `/schema` says so (`recordKey: ["company","so_order_id"]`, `recordKeyUnique: false`, `rowIdentity: "id"`) and a record carries `keyUnique: false`. **Row links can change:** the source assigns new `_id` values when it reloads the collection, so a saved `/fabric/salesOrders/records/:id` link (or a stored `id`) can stop finding its row after a reload (`404 FABRIC_RECORD_NOT_FOUND`); the record page says so.
- **Non-item lines.** Lines without an item number (blank `so_order_item_id`: text or empty lines of the order document, most of the rows) are included; the app labels the blank as "Non-item line". `itemLines=true` returns item lines only and `itemLines=false` the others (records and export, session and token); the app offers the same as *Lines: All lines / Item lines only / Non-item lines only*.
- **Cancelled orders** are included; `so_order_status` is a default column and the `status` filter.
- **Freshness.** The source provides **no "loaded on" value**, so JARC states none. `/status` reports `latestDate` (the newest posting date the source holds) and `latestDateNotAfterToday`; the app shows "Latest posting date in the source (a business date, not a load time)". The source can be behind today: that date says how far the data reaches, not when it was loaded, and nothing newer exists to read.
- **Default date window.** Without `dateFrom` / `dateTo`, a list shows the 30 days ending at the **latest posting date that is not after today** (`latestDateNotAfterToday`), not the 30 days ending today: on this stale source a window ending today would be empty and the first view would read as "no data". A reader therefore first sees the most recent month the source actually holds, with the window stated under the list ("Showing … – … (UTC)") and the freshness line next to it; explicit dates (at most 92 days) reach every other row, and a future-dated row never moves the first view into the future. The response marks it (`pagination.windowIsDefault`).
- **Complete export.** `GET /salesOrders/export` with no dates returns **every** authorized source row: every dated partition from the earliest to the latest posting date (future-dated rows included), then the rows without a date, with non-item lines and cancelled orders included; complete only with the final `{"type":"end","complete":true}` line.
- **Tokens.** Only the explicit scope `fabric.salesOrders.read` reads it. Existing keys never gain it and `fabric.sales.read` does not include it (`403 INSUFFICIENT_SCOPE`); the key form never pre-ticks it.
- Filters `status`, `orderNo`, `customerId`, `itemNo`, `locationCode`, `itemLines`; sorts `date`, `orderNo`; all 22 source fields and why each is or isn't served: `Fabric-Data-Plan/phase10-sales-orders/02-FIELD-ACCESS-MATRIX.md`.

**Date window:** `dateFrom` / `dateTo` (UTC days, inclusive). Without them, the 30 days ending at the dataset's **latest date** (from the index, or one bounded aggregate in small mode; cached 60 s), or today when that isn't known. At most 92 days, except inventory in small mode, which may also be read with no dates at all (the whole collection, page by page). Inventory `Expiration_Date` values before 1900 (Business Central's blank `0001-01-01`) are returned as `null`.

Routes (GET/HEAD only, `Cache-Control: no-store`, 30 requests per 10 s per person), under `/api/v1/fabric` (session) and `/api/v1/external/fabric` (Fabric API token; the token's dataset scopes decide which datasets it reads, otherwise `403 INSUFFICIENT_SCOPE`):

- `GET /status` — per dataset: mode (`indexed`, `small` or `unavailable`), estimate, missing indexes, earliest and latest date.
- `GET /:dataset/schema` — fields (name, type, filterable, sortable, searchable), filters, sorts, default columns, date field, record key.
- `GET /:dataset/records` — `dateFrom`, `dateTo`, `company` (`~` = none), `q`, the dataset's filters (sales: `salesDataSource`, `salesType`, `customerId`, `invoiceNo`; inventory: `entryType`, `documentType`, `locationCode`, `itemNo`, `open`), `sort` (sales `date`; inventory `date`, `entryNo`), `dir`, `limit` (1–200, default 100), `cursor`, `fields` (default: the default columns). No totals. Cursors are signed with a key made when the server starts and bound to the dataset, window, filters, search, sort and direction: a changed, forged or pre-restart cursor is `400 VALIDATION_ERROR` ("start again from the first page").
- `GET /:dataset/records/:id` — every permitted field; `404 FABRIC_RECORD_NOT_FOUND` once the source has been refreshed.

- `GET /:dataset/export` — **every** row in one NDJSON stream (P12 contract): the records route's filters and `fields`, optional `dateFrom`/`dateTo`, `resumeFrom` (a partition start date) and `cursor`; no `limit`/`sort`/`dir`. **No dates = the full authorized history** (earliest to latest date, future-dated rows included, then the rows without a date), in partitions of at most 92 days (smaller above `FABRIC_MAX_WINDOW_ROWS`). Lines: `start` (`dateFrom`, `dateTo`, `fullHistory`, `undated`, `partitioning`), `record`, `checkpoint` (`resumeFrom`, `cursor` — may be null —, `count`), `partition` (the last may be `undated: true`), `split` (a partition read in smaller parts; `resend: true` = rows already sent come again, de-duplicate by id), and `end` — `{"type":"end","complete":true}` is the only proof of completeness; `complete:false` carries `reason`, `resumeFrom` and `cursor`. `cursor` is signed with the per-process key (after a restart: `400 CURSOR_EXPIRED`, "resume with resumeFrom=<date>"); `resumeFrom` restarts that partition (clients de-duplicate by id). One export per token at a time (`429 EXPORT_IN_PROGRESS`), 10 minutes per response, counted once against the token rate limit; `503 FABRIC_INDEX_REQUIRED` as for records.

**Complete vs partial:** record pages carry `pagination.complete` (`= !hasMore`), `pagination.window` (`{ dateFrom, dateTo }` applied) and `pagination.windowIsDefault` (true when no dates were sent: the default 30-day window, never all data). A page with `hasMore: true` and `nextCursor: null` (the encoded position exceeded the cursor limit) can't be continued and is incomplete. The Fabric documentation and connection details present the export with no dates as the **primary** way (Power BI, Python, Node.js: complete only with the final `{"type":"end","complete":true}` line; a missing end line is a failure, exit code 1; curl is only a quick check that detects an incomplete export and doesn't continue), and the error table lists the end-line-only codes `EXPORT_POSITION_TOO_LONG` (500) and `FABRIC_UNDATED_UNSUPPORTED` (501), with a separate *Total data and limits* section (page size: `/records` 100 by default, 200 at most, `LIMITS` in `fabric/validation.js`; request rate: 60 a minute per token, `FABRIC_API_RATE_PER_MINUTE`, 30 per 10 s and 3 at once, one export per token and 2 in all, `FABRIC_EXPORT_CAPS` in `fabric/export.js`; response duration: 10 minutes, then `complete:false` with `resumeFrom`/`cursor`). **Advanced**: explicit 92-day windows from `/status` `earliestDate`–`latestDate` (Power Automate, n8n, Apps Script); a finished window is only that window. Rows without a date are in no window: after the last window those examples check `/status` `datasets.<name>.undated` — `true`: read them with `/{dataset}/export?resumeFrom=undated` (n8n, Apps Script) or fail saying the export is needed (Power Automate); `null`: incomplete; `false`: done. `tests/api-docs-examples-real.test.js` runs the board and Fabric export examples (Node.js and Python) against the real app. Tokens can't reach `/invoices…` or `/:dataset/values` (404).

`:dataset` is `sales`, `inventory`, `customerLedger` (the ledger only for its readers, and for tokens only with its scope), `salesOrders` (every reader; for tokens only with `fabric.salesOrders.read`; see **Sales Orders** above), `receivingReport` (every reader; for tokens only with `fabric.receivingReport.read`; see **Receiving Report** above), `issuance` (every reader; for tokens only with `fabric.issuance.read`; see **Issuance** above) or `purchaseOrders` (every reader; for tokens only with `fabric.purchaseOrders.read`, otherwise `403 INSUFFICIENT_SCOPE`; filters `status`, `cancelled`, `documentNo`, `vendorNo`, `itemNo`, `locationCode`, `currencyCode`, `vendorPostingGroup`; sorts `date`, `docNo`; its date is `Order_Date`, and `/status` `latestDate` is the newest order date the source holds, which can be well before today; `latestDateNotAfterToday`, only on this dataset, Sales Orders and the Receiving Report, is the newest one that is not after today, where the default window ends, so a future-dated order never moves the first view into the future; an `Order_Date` of 0001-01-01 is shown as blank and is not reported as `earliestDate`); anything else (another collection's name, `FactSales`, `Sales`, …) is the same `404 NOT_FOUND`, which never repeats the name. With `FABRIC_INVOICE_VIEWS=true` the session API also has `/invoices`, `/invoices/:company/:invoiceNo` (`~` = no company), `…/lines` and `…/lines/:lineId`; `/sales-lines` was replaced by `/sales/records`. Fabric paths and queries are never written to the server log. The pages `/fabric/inventory`, `/fabric/sales`, `/fabric/api` and `/fabric/{inventory|sales}/records/:id` (and `/fabric/invoices…` with the invoice views) serve the app while it's on.

## Limits on large selections

Nothing processes part of a selection without saying so.

| Action | Limit | Past the limit |
| --- | --- | --- |
| Export from the toolbar | None. Every record of the view, read page by page | A failure partway downloads nothing and says so |
| Export from the selection bar | Every selected record, including any a later search hides | Not applicable |
| Select all | 5,000 records | Nothing is selected. A message gives the count and the limit, and points to Export |
| Shift-click a range on a partly loaded board | The rows loaded so far | A message says rows still loading aren't included |
| Duplicating or deleting a group with its records on a large board | Not available | Refused with a message; nothing changes |
| `POST` and `PATCH` record batches in the API | 5,000 per request, in one transaction | Refused with `400` |
| Browser import of CSV or JSON | 5,000 rows | Refused before anything is written |
| Excel and CSV import wizard | New boards only; 100,000 rows, 25 MB | Refused before anything is written |

## Search cutover

The search index (`RECORD_SEARCH_INDEX=on`) is the intended implementation. Reading record cells directly remains only as a temporary recovery path: search uses it whenever the index isn't verified, and `RECORD_SEARCH_INDEX=off` selects it as the rollback. Remove that path, and the shadow comparison, once production has been verified on the index.

1. Keep `RECORD_SEARCH_INDEX=shadow` until the cutover is approved.
2. Confirm the index matches the records, read-only: `node server/scripts/search-index.js verify --target production --railway-stdin`. It must report 0 missing, 0 stale and 0 extra.
3. Check the logs for `[search-index] shadow difference`. A difference within seconds of an edit is normal, because the index updates just after a save. Anything else needs explaining first.
4. Set `RECORD_SEARCH_INDEX=on`. Railway restarts the service; search keeps answering from the records until the log says `[search-index] on: ready`.
5. Verify global search, search on a large board, filtered views, and a search after an edit and after a deletion.

**Rollback:** set `RECORD_SEARCH_INDEX=shadow`. Search answers from the records right after the restart. Records are never changed by the index, so no data needs restoring. `recordSearch` can be rebuilt at any time.
