// Mirror v1, doc 35 F2: configuration-time source checks (RelatedService.checkMirrorSources, behind the mirrorChecks option, which no
// route passes yet), and the source-type table shared with read time (domain/mirror-sources.js, D-35-3 pending). Service level,
// in-memory fakes only: no database, no browser, no network.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { RelatedService } = require("../src/services/related-service");
const { CAP } = require("../src/auth/capabilities");
const MS = require("../src/domain/mirror-sources");
const { COLUMN_TYPES, MIRROR_SHOWS } = require("../src/domain/board-schema");

const hex = (n) => String(n).padStart(24, "0");
const OPEN = hex(1), HIDDEN = hex(2), OTHER = hex(3);
const target = { _id: OPEN, columns: [
  { key: "serial", type: "text" }, { key: "value", type: "number" }, { key: "due", type: "date" }, { key: "state", type: "status" },
  { key: "who", type: "owner" }, { key: "docs", type: "files" }, { key: "link", type: "connect" }, { key: "copy", type: "mirror" }] };
const hidden = { _id: HIDDEN, columns: [{ key: "value", type: "number" }] };
const other = { _id: OTHER, columns: [{ key: "value", type: "number" }] };

// A request authorization context (auth/authz-context.js shape) over fixed boards; `hidden` can't be viewed. Counts its reads.
function context() {
  const boards = new Map([[OPEN, target], [HIDDEN, hidden], [OTHER, other]]);
  const ctx = { reads: [], async visibility() {}, async boards(ids, projection) { ctx.reads.push({ ids: [...ids], projection }); return new Map(ids.filter((id) => boards.has(id)).map((id) => [id, boards.get(id)])); },
    can: (cap, b) => [CAP.BOARD_VIEW, CAP.RECORD_VIEW].includes(cap) && b?._id !== HIDDEN,
    // F3: the author may configure Mirrors on the host board (mirror.configure); see tests/mirror-v1-config.test.js for refusals.
    async canBoard(cap, id) { return cap === CAP.MIRROR_CONFIGURE && String(id) === HOST; } };
  return ctx;
}
const HOST = hex(9);
// Mirror v1 (doc 35 F3): checkColumns needs the host whose mirror.configure is checked; these tests configure host HOST.
const service = (opts = {}) => {
  const s = new RelatedService({ repos: {}, access: {}, mirrorConfig: true, mirrorChecks: true, ...opts });
  const check = s.checkColumns.bind(s);
  s.checkColumns = (ctx, columns, before, o = {}) => check(ctx, columns, before, { host: { boardId: HOST }, ...o });
  return s;
};
const connect = (key, boardId) => ({ key, label: key, type: "connect", link: { boardId }, multiple: true });
const mirror = (key, via, column, show) => ({ key, label: key, type: "mirror", mirror: { via, column, show } });
const refusal = async (p) => { try { await p; } catch (e) { return { status: e.status ?? e.statusCode, code: e.code, reason: e.details?.reason, message: e.message }; } return null; };

describe("shared source-type table (domain/mirror-sources.js)", () => {
  // The read-time rule exactly as it stood at 00548b6 (related-service.js), kept here as the reference.
  const before = (show, type) => !(new Set(["mirror", "connect", "files"]).has(type) || (new Set(["sum", "avg", "min", "max"]).has(show) && !new Set(["number", "text"]).has(type)) || (new Set(["earliest", "latest"]).has(show) && !new Set(["date", "text"]).has(type)));

  test("the policy in force is CURRENT and gives the same answer as 00548b6 for every type × show (no read-time change)", () => {
    assert.equal(MS.SOURCE_POLICY, MS.CURRENT, "D-35-3 is not decided: the strict policy must not be in force");
    for (const type of COLUMN_TYPES) for (const show of MIRROR_SHOWS) assert.equal(MS.sourceFits(show, type), before(show, type), `${type} as ${show}`);
    assert.equal(MS.sourceFits(undefined, "text"), true, "a missing show means list");
  });

  test("STRICT (D-35-3 proposal) differs only for text as a number or date, and for People", () => {
    const diffs = [];
    for (const type of COLUMN_TYPES) for (const show of MIRROR_SHOWS) if (MS.sourceFits(show, type, MS.STRICT) !== MS.sourceFits(show, type, MS.CURRENT)) diffs.push(`${type}:${show}`);
    assert.deepEqual(diffs.sort(), ["owner:count", "owner:list", "text:avg", "text:earliest", "text:latest", "text:max", "text:min", "text:sum"]);
  });

  test("connect, mirror and files are refused under every policy (depth 1, no chains)", () => {
    for (const policy of [MS.CURRENT, MS.STRICT]) for (const type of ["connect", "mirror", "files"]) for (const show of MIRROR_SHOWS) assert.equal(MS.sourceFits(show, type, policy), false, `${type} ${show}`);
  });
});

describe("checkMirrorSources (doc 35 F2), behind mirrorChecks", () => {
  const before = [connect("client", OPEN), connect("secret", HIDDEN)];

  test("off by default: a new Mirror with a bad source is not checked, and nothing is read", async () => {
    const ctx = context();
    await new RelatedService({ repos: {}, access: {}, mirrorConfig: true }).checkColumns(ctx, [mirror("m", "client", "docs", "list")], before);
    assert.equal(ctx.reads.length, 0);
  });

  test("the R7 code gate still comes first: mirrorConfig false refuses before any source check or read", async () => {
    const ctx = context();
    const r = await refusal(service({ mirrorConfig: false }).checkColumns(ctx, [mirror("m", "client", "value", "sum")], before));
    assert.equal(r.reason, "mirror-not-available");
    assert.equal(ctx.reads.length, 0);
  });

  test("accepted: sources that fit their show under the policy in force", async () => {
    for (const [column, show] of [["value", "sum"], ["value", "avg"], ["due", "earliest"], ["state", "list"], ["state", "count"], ["serial", "list"], ["who", "list"], ["serial", "sum"]]) {
      assert.equal(await refusal(service().checkColumns(context(), [mirror("m", "client", column, show)], before)), null, `${column} as ${show}`);
    }
  });

  test("refused: a source that doesn't exist (400 source-missing)", async () => {
    const r = await refusal(service().checkColumns(context(), [mirror("m", "client", "gone", "list")], before));
    assert.deepEqual([r.status, r.code, r.reason], [400, "VALIDATION_ERROR", "source-missing"]);
  });

  test("refused: chains and Files, and a type that doesn't fit the show (400 source-type)", async () => {
    for (const [column, show] of [["docs", "list"], ["link", "count"], ["copy", "list"], ["state", "sum"], ["value", "earliest"], ["due", "avg"]]) {
      const r = await refusal(service().checkColumns(context(), [mirror("m", "client", column, show)], before));
      assert.deepEqual([r?.status, r?.reason], [400, "source-type"], `${column} as ${show}`);
    }
  });

  test("a linked board the author can't open: the same 403 whether the source exists or not, fits or not (no oracle)", async () => {
    const answers = [];
    for (const [column, show] of [["value", "sum"], ["value", "earliest"], ["gone", "list"]]) {
      const r = await refusal(service().checkColumns(context(), [mirror("m", "secret", column, show)], before));
      answers.push(JSON.stringify([r.status, r.code, r.reason, r.message]));
    }
    assert.equal(new Set(answers).size, 1, answers.join(" | "));
    assert.match(answers[0], /403/);
    assert.doesNotMatch(answers[0], /number|value|source/i);
  });

  test("a Mirror that doesn't follow a Connect column of this board: 400 connect-missing, before any read", async () => {
    const ctx = context();
    const r = await refusal(service().checkColumns(ctx, [mirror("m", "nowhere", "value", "sum")], before));
    assert.deepEqual([r.status, r.reason], [400, "connect-missing"]);
    assert.equal(ctx.reads.length, 0);
  });

  test("only new or changed Mirrors are checked; a Connect column in the same request is used; one boards read for all", async () => {
    const stored = [...before, mirror("old", "client", "docs", "list")]; // a stored legacy shape: never re-checked unless changed
    let ctx = context();
    assert.equal(await refusal(service().checkColumns(ctx, [mirror("old", "client", "docs", "list")], stored)), null);
    assert.equal(ctx.reads.length, 0, "unchanged Mirror: no read");
    ctx = context();
    const r = await refusal(service().checkColumns(ctx, [mirror("old", "client", "docs", "count")], stored));
    assert.equal(r.reason, "source-type", "a changed Mirror is checked");
    ctx = context();
    assert.equal(await refusal(service().checkColumns(ctx, [connect("third", OTHER), mirror("a", "third", "value", "max"), mirror("b", "client", "value", "min"), mirror("c", "client", "due", "latest")], before)), null);
    const mirrorReads = ctx.reads.filter((x) => x.projection && x.projection.columns === 1);
    assert.equal(mirrorReads.length, 1, "one boards $in for every linked board");
    assert.deepEqual(new Set(mirrorReads[0].ids), new Set([OPEN, OTHER]));
  });
});
