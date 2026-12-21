// Fabric Data preferences of the signed-in person: how many rows a Fabric page shows. One number, stored on the person's own
// user document in JARC's database (users.preferences.fabric = { rowsPerPage, updatedAt }, repositories/mongo/user-repository.js
// setPreferences), never in Fabric's and never in the browser alone, so it follows the person to every dataset, browser and visit.
// Mounted at /fabric/preferences after `identify` and requireFabricDataRead (fabric/access.js), BEFORE the GET-only Fabric data
// router: every route needs a signed-in Fabric reader's session, and a change needs the CSRF token (auth/session.js). API tokens
// are never accepted (they use /external/fabric, which never mounts this). The person is ALWAYS the session's (req.actor.userId):
// nothing in the request can name another person. Nothing but the number is stored: no record, filter, dataset or credential.
//
//   GET /fabric/preferences                      → { rowsPerPage: integer | null, defaultRowsPerPage: 200, maxRowsPerPage }
//                                                  (+ storedOutOfRange: true only when a stored number is above the maximum)
//   PUT /fabric/preferences { rowsPerPage }      rowsPerPage: a whole number from 1 to maxRowsPerPage, or null (back to the default)
//                                                → the same answer as GET
// rowsPerPage null = the person has chosen nothing: the page shows defaultRowsPerPage rows. A value is never clamped or replaced:
// anything that isn't a whole number in range is refused with 400 VALIDATION_ERROR saying why, and the stored value stays.
// The number is the BROWSER's page size: the record routes keep their own limit (at most 200 rows a request, fabric/validation.js
// LIMITS.recordPageMax); the browser fills a larger page from several bounded requests.
const express = require("express");
const { ApiError, sendError, apiNotFound } = require("../middleware/errors");
const { allowOnly, requireBody } = require("../validation/common");
const { fabricLimiter } = require("../fabric/router");

const DEFAULT_ROWS_PER_PAGE = 200;
// ACCEPTED BY THE OWNER on 2026-12-21 as the initial maximum: the largest rows-per-page a person can save. It is the chosen
// OPERATIONAL limit, not a fundamental one: larger pages are possible in principle (the browser would pace more requests). A page of
// this size is 25 record requests of 200 rows; above it a single page is slow to assemble and heavy to render. Raising it is a
// new owner decision; the request limits (fabric/router.js, fabric/validation.js) do not change with it.
const MAX_ROWS_PER_PAGE = 5000;
const BODY_LIMIT_BYTES = 1024;

const invalid = (reason, message, max) => new ApiError(400, "VALIDATION_ERROR", message, { path: "rowsPerPage", reason, min: 1, max });

// The value of a PUT: a whole number from 1 to max, or null. Never converted: "200" (text), 200.5, 0, -5 and 1e9 are refused.
function rowsPerPageFrom(value, max = MAX_ROWS_PER_PAGE) {
  if (value === undefined) throw invalid("required", `Send rowsPerPage: a whole number from 1 to ${max}, or null to use the default (${DEFAULT_ROWS_PER_PAGE}).`, max);
  if (value === null) return null;
  if (typeof value !== "number") throw invalid("type", "Rows per page must be a number (not text).", max);
  if (!Number.isFinite(value) || !Number.isInteger(value)) throw invalid("integer", "Rows per page must be a whole number, without a fraction.", max);
  if (value < 1) throw invalid("min", "Rows per page must be at least 1.", max);
  if (value > max) throw invalid("max", `Rows per page can be at most ${max} for now.`, max);
  return value;
}
// What is stored, as this person's answer: a value that is not a whole number in range (never written by this route) reads as
// "nothing chosen" rather than as a number nobody chose.
const stored = (user, max) => { const n = user?.preferences?.fabric?.rowsPerPage; return Number.isInteger(n) && n >= 1 && n <= max ? n : null; };
// A stored whole number ABOVE the maximum (saved when the maximum was higher, or written outside this route): still read as
// nothing chosen, never clamped, but the answer says so (storedOutOfRange: true) so the page can tell the person why it shows
// the default. Only then: the field is absent in every other answer.
const storedAboveMax = (user, max) => { const n = user?.preferences?.fabric?.rowsPerPage; return Number.isInteger(n) && n > max; };

// repos: the data layer's repositories (users). readLimiter / writeLimiter: (userKey) → 0 when allowed, otherwise the whole
// seconds until this person's next request can be accepted (fabric/router.js fabricLimiter), per signed-in person (null: off).
// The preference limits are this route's own (120 reads and 30 changes a minute a person), separate from the data routes'; a
// refusal carries Retry-After with exactly that wait, so a client never has to guess (and never retries too early).
function fabricPreferenceRoutes({ repos, maxRowsPerPage = MAX_ROWS_PER_PAGE, now = () => new Date(), readLimiter = fabricLimiter({ perWindow: 120, windowMs: 60 * 1000 }), writeLimiter = fabricLimiter({ perWindow: 30, windowMs: 60 * 1000 }) }) {
  if (!repos?.users) throw new Error("fabricPreferenceRoutes needs the user repository.");
  const router = express.Router();
  const answer = (rowsPerPage) => ({ rowsPerPage, defaultRowsPerPage: DEFAULT_ROWS_PER_PAGE, maxRowsPerPage });
  const send = (res, body) => res.status(200).set("Cache-Control", "no-store").json(body);

  router.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    // Never with an API token, and only after requireFabricDataRead (fails closed if mounted without it).
    if (req.get("authorization") !== undefined || !req.actor || req.fabricAccess?.via !== "session") return sendError(res, 401, "UNAUTHENTICATED", "Sign in to JARC to use Fabric Data preferences.");
    if (Number(req.get("content-length") || 0) > BODY_LIMIT_BYTES) return sendError(res, 413, "PAYLOAD_TOO_LARGE", "The data is larger than the server accepts.");
    const limiter = req.method === "GET" || req.method === "HEAD" ? readLimiter : writeLimiter;
    const wait = limiter ? limiter(String(req.actor.userId)) : 0;
    if (wait) { res.set("Retry-After", String(wait)); return sendError(res, 429, "RATE_LIMITED", "Too many preference requests. Wait a few seconds and try again."); }
    return next();
  });

  router.get("/", async (req, res) => {
    allowOnly(req.query, [], "the query");
    const user = await repos.users.findById(req.actor.userId);
    send(res, { ...answer(stored(user, maxRowsPerPage)), ...(storedAboveMax(user, maxRowsPerPage) ? { storedOutOfRange: true } : {}) });
  });

  router.put("/", async (req, res) => {
    allowOnly(req.query, [], "the query");
    const body = requireBody(req.body);
    allowOnly(body, ["rowsPerPage"], "the Fabric preferences");
    const rowsPerPage = rowsPerPageFrom(body.rowsPerPage, maxRowsPerPage);
    // Only this person's own document, only the fabric part of its preferences, only the number and when it was set.
    await repos.users.setPreferences(req.actor.userId, { fabric: { rowsPerPage, updatedAt: now() } });
    send(res, answer(rowsPerPage));
  });

  router.use(apiNotFound);
  return router;
}

module.exports = { fabricPreferenceRoutes, FABRIC_DEFAULT_ROWS_PER_PAGE: DEFAULT_ROWS_PER_PAGE, FABRIC_MAX_ROWS_PER_PAGE: MAX_ROWS_PER_PAGE, _internal: { rowsPerPageFrom } };
