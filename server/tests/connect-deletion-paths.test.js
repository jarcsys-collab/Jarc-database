// Connect deletion paths (doc 25 finding 5, §6): EVERY code path that deletes records, boards, workspaces or Connect columns is
// listed here with what must happen to Connect cells / recordLinks rows. Today (Connect off in production, recordLinks not
// written by any route) nothing is cascaded: readers ignore dangling IDs, tolerant writes drop them and report droppedLinks.
// The cascades are C3.1-4 (required before Connect activation); their tests are prepared as todo below, and the real-Mongo
// building blocks (RecordLinkService.deleteRecord / cascade / onBoardDeleted / onColumnDeleted) are proven in
// record-links-real-mongo / record-links-concurrency. A NEW deletion call site anywhere in server/src fails this test until it is
// classified here. Static scan only (no database).
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path");

const SRC = path.resolve(__dirname, "..", "src");
const DELETES = /\brecords\.(deleteVersioned|bulkDelete|deleteByBoard|deleteByWorkspace|deleteMany|deleteOne)\(|collection\("records"\)\.(deleteMany|deleteOne|bulkWrite)\(|col\("records"\)\.(deleteMany|deleteOne)\(/g;
// file → number of record-deleting calls, and what each path must do once Connect is active (class b = before activation).
const INVENTORY = {
  "services/record-service.js": { calls: 4, paths: [
    "create(): board deleted meanwhile → the new record is removed (deleteVersioned, version 1): no links yet — nothing to do",
    "delete(): single record (DELETE /records/:id) → (b) deleteRecord in one transaction: pull its ID from source cells (≤ 2,000, else paced job) + its own rows",
    "createMany(): board deleted meanwhile → deleteByBoard: board gone — onBoardDeleted sweep covers it",
    "deleteMany(): bulkDelete in one transaction → (b) the same cascade for every deleted ID, in that transaction"] },
  "routes/resources.js": { calls: 1, paths: ["POST /boards/:id/records/delete → services.records.deleteMany (see ROUTE_PATHS)"] },
  "repositories/mongo/record-repository.js": { calls: 0, paths: ["bulkDelete / deleteByBoard / deleteByWorkspace definitions (called from the services listed)"] },
  "services/board-service.js": { calls: 2, paths: ["delete(): board + its records (transaction + sweep) → (b) onBoardDeleted (from_board_column + to_board, paced); source cells keep IDs → `broken` (C3.0-a)"] },
  "services/workspace-service.js": { calls: 2, paths: ["delete(): every board of the workspace → (b) onBoardDeleted per board (read the board IDs before deleting, as files/comments do)"] },
  "services/import-job-service.js": { calls: 2, paths: [
    "remove-board (POST /imports/:id/remove-board): an import's records in batches, then the board → (b) per batch cascade (inbound links from other boards) + onBoardDeleted",
    "board deleted while importing → leftovers removed: board gone — onBoardDeleted covers it"] },
  "migration/monday/rollback.js": { calls: 1, paths: ["monday migration rollback (version-1 imported records only): monday relations are text snapshots, never Connect — but a JARC Connect cell may point at a migrated record → (b) cascade per batch"] }
};
const ROUTE_PATHS = [
  "resources.js POST /boards/:id/records/delete → services.records.deleteMany (bulk; also the browser's group-delete-with-records and the originals of a record MOVE) → (b) cascade for every deleted ID in the same transaction",
  "resources.js DELETE /boards/:id/columns/:key → schema.deleteColumn (refused while Mirrors follow) → (b) onColumnDeleted (paced)",
  "resources.js PATCH /records/:id archived:true → archive: NO cascade (links stay; archived records can't be newly linked: link guard)",
  "external-api.js (token API): general writes for records.write keys since 00a3352 — exactly POST /boards/:id/records (create), PATCH /records/:id (values only) and POST /records/:id/archive (archive: NO cascade, as the session archive), all through services/record-writes.js → services.records.create / update; NO DELETE and no record / board / workspace / column deletion; Connect link writes only while JARC_FEATURE_CONNECT_BOARDS is on. external-fabric.js (Fabric API): READ-ONLY, GET/HEAD only (asserted below)"
];

function scan(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) scan(full, out);
    else if (entry.name.endsWith(".js")) out.push(full);
  }
  return out;
}

describe("Connect: every record / board / workspace / column deletion path is classified", () => {
  test("record-deleting call sites in server/src match the inventory (a new one must be classified here)", () => {
    const found = {};
    for (const file of scan(SRC)) {
      const rel = path.relative(SRC, file).split(path.sep).join("/");
      if (rel.startsWith("relations/")) continue; // the recordLinks single writer itself
      const n = (fs.readFileSync(file, "utf8").match(DELETES) || []).length;
      if (n) found[rel] = n;
    }
    const expected = Object.fromEntries(Object.entries(INVENTORY).filter(([, v]) => v.calls).map(([k, v]) => [k, v.calls]));
    assert.deepEqual(found, expected, `unclassified or changed deletion paths:\n${JSON.stringify(found, null, 2)}`);
  });

  test("no deletion through tokens: the token API writes only create / update / archive via the classified write path; the Fabric API is read-only", () => {
    const read = (f) => fs.readFileSync(path.join(SRC, f), "utf8");
    const api = read("routes/external-api.js"), writePath = read("services/record-writes.js");
    // The token API's routes: GETs, and exactly these three writes (API writes are on since 00a3352). No DELETE / PUT / all().
    // Paths in double quotes, single quotes or template literals; a route whose path isn't a literal fails (it can't be classified).
    const ROUTE = /router\.(get|post|put|patch|delete|all)\(\s*(["'`])([^"'`]+)\2/g;
    const routeMatches = [...api.matchAll(ROUTE)];
    assert.equal(routeMatches.length, (api.match(/router\.(get|post|put|patch|delete|all)\(/g) || []).length, "every route has a literal path");
    const routes = routeMatches.map(([, m, , p]) => `${m.toUpperCase()} ${p}`);
    assert.deepEqual(routes.filter((r) => !r.startsWith("GET ")), ["POST /boards/:boardId/records", "PATCH /records/:recordId", "POST /records/:recordId/archive"], "the token API's write routes");
    assert.doesNotMatch(api, /router\.(put|delete|all)\(|\.route\(/, "no DELETE, PUT or catch-all route");
    // What a write route's handler may call: an explicit allow-list (strings and comments removed first). Anything else (a new
    // helper, a repository, a delete) fails until it is classified here.
    const WRITE_HANDLER_CALLS = new Set(["router.post", "router.patch", "async", "if", "catch", "return", // the registration and keywords
      "noQuery", "boardParam", "req.get", "IDEMPOTENCY_KEY.test", "ApiError", "fail", "String", "hex", // request checks
      "writer", "scopedBoard", "keyRecord", "writeBody", "expectedVersionOf", "checkValues", "tokenCtx", "listedTarget", // key scope, authorizeWrite, body
      "idempotency.preflight", "idempotency.runCreate", "runWithVia", "writes.create", "writes.update", "writeError", // the shared write path
      "writtenRecord", "send", "res.set", "res.status", ".json"]); // the answer
    const strip = (t) => t.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|`(?:[^`\\]|\\.)*`|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, (s) => (s.startsWith("/") ? "" : '""'));
    for (const m of routeMatches.filter(([, method]) => method !== "get")) {
      const rest = api.slice(m.index + 1), end = rest.search(/\n\s*router\./);
      const handler = strip(api.slice(m.index, m.index + 1 + (end < 0 ? rest.length : end)));
      const calls = new Set([...handler.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*\(/g)].map((c) => c[1].replace(/\s+/g, "")));
      for (const c of handler.matchAll(/\)\s*\.\s*([A-Za-z_$][\w$]*)\s*\(/g)) calls.add(`.${c[1]}`);
      assert.deepEqual([...calls].filter((c) => !WRITE_HANDLER_CALLS.has(c)), [], `${m[1].toUpperCase()} ${m[3]}: calls outside the allow-list`);
    }
    // The method guard (readOnlyGuard's writeMethodOf) lets through only those three, and never DELETE: every other method is 405.
    const guard = /const WRITE_PATHS = Object\.freeze\(\[([\s\S]*?)\]\);/.exec(api);
    assert.ok(guard, "WRITE_PATHS found");
    assert.deepEqual([...guard[1].matchAll(/,\s*"([A-Z]+)"\]/g)].map((m) => m[1]), ["POST", "PATCH", "POST"]);
    // Every write goes through services/record-writes.js (create / update only); nothing on either path deletes anything.
    const DELETING = /\b(deleteMany|deleteOne|deleteVersioned|bulkDelete|deleteByBoard|deleteByWorkspace|deleteRecords?|deleteColumn|findOneAndDelete|onBoardDeleted|onColumnDeleted)\(|services\.(records|boards|workspaces|schema)\.delete\(|services\.(boards|workspaces|schema)\./;
    for (const [f, text] of [["routes/external-api.js", api], ["services/record-writes.js", writePath]]) {
      assert.equal((text.match(DELETES) || []).length, 0, `${f}: no record-deleting call`);
      assert.doesNotMatch(text, DELETING, f);
    }
    assert.deepEqual([...new Set([...api.matchAll(/\bwrites\.(\w+)\(/g)].map((m) => m[1]))].sort(), ["create", "update"], "the token API calls only the shared write path");
    assert.deepEqual([...new Set([...writePath.matchAll(/services\.records\.(\w+)\(/g)].map((m) => m[1]))].sort(), ["board", "create", "update"], "the write path calls only create / update (and reads the board)");
    // The archive is an update that sets archived: true and nothing else; PATCH writes values only (never archived, never a move).
    assert.match(api, /body: \{ expectedVersion, archived: true \}/, "archive sets archived only");
    assert.match(api, /body: \{ expectedVersion, values: \{ \.\.\.body\.values \} \}/, "PATCH writes values only");
    // The Fabric API: GET/HEAD only (its guard has no writeMethodOf, so every other method is 405) and its data router has no write route.
    const fabric = read("routes/external-fabric.js");
    assert.doesNotMatch(fabric, /router\.(post|put|patch|delete|all)\(/, "routes/external-fabric.js");
    assert.match(fabric, /readOnlyGuard\(\{ environment \}\)/, "the Fabric API's guard allows no write method");
    for (const file of scan(path.join(SRC, "fabric"))) assert.doesNotMatch(fs.readFileSync(file, "utf8"), /\brouter\.(post|put|patch|delete|all)\(/, path.relative(SRC, file));
  });

  test("route deletion paths reach only the classified services", () => {
    const text = fs.readFileSync(path.join(SRC, "routes", "resources.js"), "utf8");
    for (const call of ["services.records.deleteMany(", "services.records.delete(", "services.boards.delete(", "services.workspaces.delete(", "services.schema.deleteColumn("]) assert.ok(text.includes(call), call);
    assert.equal(ROUTE_PATHS.length, 4);
  });

  // Prepared for C3.1-4 (required before Connect activation; wiring is gated on JARC_FEATURE_CONNECT_BOARDS + a ready index):
  test.todo("DELETE /records/:id: the deleted record's ID is pulled from every source cell and its rows go, in the delete transaction (activity IDs only, SSE per source board)");
  test.todo("POST /boards/:id/records/delete (bulk, group delete with records, move originals): the same cascade for every deleted ID; > 2,000 inbound → paced job, resumable");
  test.todo("DELETE /boards/:id and DELETE /workspaces/:id: onBoardDeleted for each board (from + to rows); source cells keep the IDs and /related reports `broken`");
  test.todo("DELETE /boards/:id/columns/:key on a Connect column: onColumnDeleted; the retired column's activity stays redacted");
  test.todo("POST /imports/:id/remove-board and the monday rollback: per-batch cascade for inbound links, then the board sweep");
  test.todo("reconcile --verify reports 0 after every path above under concurrent link saves (real Mongo)");
});
