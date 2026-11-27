// Shadow authorization evaluator (auth/authz-shadow.js; EM plan 49 §5). In-memory only, synthetic IDs, no MongoDB.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const { Access } = require("../src/auth/access");
const { ALL_CAPS, CAP } = require("../src/auth/capabilities");
const shadow = require("../src/auth/authz-shadow");
const { ShadowEvaluator, parseShadowMode, outcomeOf, classify, classifyScope, candidateBoardOutcome, roleBasedWorkspaceRole } = shadow;

const err = (status, code) => Object.assign(new Error("x"), { status, code });
const logs = () => { const lines = []; return { lines, log: (l) => lines.push(l) }; };

describe("mode: off by default", () => {
  test("parseShadowMode: unset/empty → off; off | log; anything else throws", () => {
    assert.equal(parseShadowMode(undefined), "off");
    assert.equal(parseShadowMode(""), "off");
    assert.equal(parseShadowMode("off"), "off");
    assert.equal(parseShadowMode("log"), "log");
    for (const bad of ["LOG", "on", "true", " log", 1, {}]) assert.throws(() => parseShadowMode(bad), /off or log/);
  });

  test("off: the candidate is never called and nothing is counted or logged", () => {
    const logger = logs();
    const ev = new ShadowEvaluator({ logger });
    assert.equal(ev.enabled, false);
    let called = 0;
    ev.shadow({ surface: "board", cap: CAP.BOARD_VIEW, actual: "allow" }, () => { called += 1; return "not_found"; });
    ev.observe({ surface: "board", cap: CAP.BOARD_VIEW, actual: "allow", candidate: "not_found" });
    ev.observeScope({ actualCount: null, candidateCount: 1, totalCount: 8 });
    assert.equal(called, 0);
    assert.equal(ev.snapshot().totals.compared, 0);
    assert.equal(ev.flush({ force: true }), null);
    assert.deepEqual(logger.lines, []);
  });

  test("an unknown mode refuses construction", () => {
    assert.throws(() => new ShadowEvaluator({ mode: "enforce" }), /off or log/);
  });
});

describe("outcomes and classification", () => {
  test("outcomeOf reads only status and code", () => {
    assert.equal(outcomeOf(null), "allow");
    assert.equal(outcomeOf({ board: {}, role: "VIEWER" }), "allow");
    assert.equal(outcomeOf(err(404, "NOT_FOUND")), "not_found");
    assert.equal(outcomeOf(err(403, "FORBIDDEN")), "forbidden");
    assert.equal(outcomeOf(err(403, "READ_ONLY_BOARD")), "read_only");
    assert.equal(outcomeOf(err(500, "X")), "error");
    assert.equal(outcomeOf(new TypeError("boom")), "error");
    assert.equal(outcomeOf("nonsense"), "error");
  });

  test("classify: SAME, narrowings and the WOULD_ALLOW widening", () => {
    assert.equal(classify("allow", "allow"), "SAME");
    assert.equal(classify("allow", "not_found"), "WOULD_404");
    assert.equal(classify("allow", "forbidden"), "WOULD_403");
    assert.equal(classify("allow", "read_only"), "WOULD_READ_ONLY");
    assert.equal(classify("forbidden", "allow"), "WOULD_ALLOW");
    assert.equal(classify("allow", "error"), "WOULD_ERROR");
  });

  test("classifyScope compares counts only (null = every workspace)", () => {
    assert.equal(classifyScope(null, null), "SAME");
    assert.equal(classifyScope(null, 3, 8), "SCOPE_NARROWED");
    assert.equal(classifyScope(null, 8, 8), "SAME");
    assert.equal(classifyScope(2, 5), "SCOPE_WIDENED");
    assert.equal(classifyScope(2, 2), "SAME");
  });
});

describe("counting (mode log)", () => {
  test("SAME is compared but not a mismatch; mismatches bucket by surface, cap and code", () => {
    const ev = new ShadowEvaluator({ mode: "log" });
    ev.observe({ surface: "board", cap: CAP.BOARD_VIEW, actual: "allow", candidate: "allow" });
    ev.observe({ surface: "board", cap: CAP.BOARD_VIEW, actual: { board: {} }, candidate: err(404, "NOT_FOUND"), subject: "a" });
    ev.observe({ surface: "board", cap: CAP.BOARD_VIEW, actual: null, candidate: "not_found", subject: "b" });
    ev.observe({ surface: "board", cap: CAP.BOARD_VIEW, actual: null, candidate: "not_found", subject: "a" });
    ev.observe({ surface: "token", cap: CAP.RECORD_VIEW, actual: "forbidden", candidate: "allow" });
    const s = ev.snapshot();
    assert.deepEqual({ ...s.totals }, { compared: 5, mismatches: 4, widenings: 1, errors: 0, dropped: 0 });
    assert.deepEqual(s.buckets.map((b) => ({ ...b })), [
      { surface: "board", cap: "board.view", code: "WOULD_404", n: 3, subjects: 2, subjectsCapped: false },
      { surface: "token", cap: "record.view", code: "WOULD_ALLOW", n: 1, subjects: 0, subjectsCapped: false }
    ]);
    assert.ok(Object.isFrozen(s) && Object.isFrozen(s.buckets) && Object.isFrozen(s.buckets[0]) && Object.isFrozen(s.totals));
  });

  test("unknown surfaces and caps (or IDs passed by mistake) collapse to 'other'", () => {
    const ev = new ShadowEvaluator({ mode: "log" });
    const id = new ObjectId().toHexString();
    ev.observe({ surface: `board:${id}`, cap: id, actual: "allow", candidate: "forbidden" });
    ev.observe({ surface: "workspace", cap: "workspace.manage", actual: "allow", candidate: "forbidden" });
    const keys = ev.snapshot().buckets.map((b) => `${b.surface}|${b.cap}|${b.code}`).sort();
    assert.deepEqual(keys, ["other|other|WOULD_403", "workspace|workspace.manage|WOULD_403"]);
  });

  test("bucket count is bounded; overflow is counted as dropped", () => {
    const ev = new ShadowEvaluator({ mode: "log", maxBuckets: 2 });
    ev.observe({ surface: "board", cap: CAP.BOARD_VIEW, actual: "allow", candidate: "forbidden" });
    ev.observe({ surface: "record", cap: CAP.RECORD_VIEW, actual: "allow", candidate: "forbidden" });
    ev.observe({ surface: "search", cap: CAP.RECORD_VIEW, actual: "allow", candidate: "forbidden" });
    const s = ev.snapshot();
    assert.equal(s.buckets.length, 2);
    assert.equal(s.totals.dropped, 1);
    assert.equal(s.totals.mismatches, 3);
  });

  test("scope observations", () => {
    const ev = new ShadowEvaluator({ mode: "log" });
    ev.observeScope({ surface: "search", actualCount: null, candidateCount: 2, totalCount: 8 });
    ev.observeScope({ surface: "events", actualCount: 3, candidateCount: 3 });
    assert.deepEqual(ev.snapshot().buckets.map((b) => `${b.surface}|${b.cap}|${b.code}`), ["search|scope|SCOPE_NARROWED"]);
  });
});

describe("fail-safe", () => {
  test("a throwing candidate is counted as an error and never reaches the caller", () => {
    const ev = new ShadowEvaluator({ mode: "log" });
    assert.doesNotThrow(() => ev.shadow({ surface: "board", cap: CAP.BOARD_VIEW, actual: "allow" }, () => { throw new Error("db down"); }));
    assert.equal(ev.snapshot().totals.errors, 1);
    assert.equal(ev.shadow({ surface: "board", cap: CAP.BOARD_VIEW, actual: "allow" }, () => "allow"), undefined);
    assert.equal(ev.snapshot().totals.compared, 1);
  });

  test("async candidates: resolved values are counted later, rejections as errors; the caller isn't made to wait", async () => {
    const ev = new ShadowEvaluator({ mode: "log" });
    const r1 = ev.shadow({ surface: "board", cap: CAP.BOARD_VIEW, actual: "allow" }, async () => "not_found");
    const r2 = ev.shadow({ surface: "board", cap: CAP.BOARD_VIEW, actual: "allow" }, () => Promise.reject(new Error("x")));
    assert.equal(r1, undefined);
    assert.equal(r2, undefined);
    assert.equal(ev.snapshot().totals.compared, 0);
    await new Promise((r) => setImmediate(r));
    const t = ev.snapshot().totals;
    assert.equal(t.compared, 1);
    assert.equal(t.mismatches, 1);
    assert.equal(t.errors, 1);
  });

  test("a failing logger doesn't break flush", () => {
    const ev = new ShadowEvaluator({ mode: "log", logger: { log() { throw new Error("pipe"); } } });
    ev.observe({ surface: "board", cap: CAP.BOARD_VIEW, actual: "allow", candidate: "forbidden" });
    assert.doesNotThrow(() => ev.flush({ force: true }));
    assert.equal(ev.snapshot().totals.compared, 0);
  });

  test("the evaluator is frozen", () => {
    const ev = new ShadowEvaluator({ mode: "log" });
    assert.ok(Object.isFrozen(ev));
    assert.equal(Reflect.set(ev, "mode", "off"), false);
    assert.equal(Reflect.set(ev, "extra", 1), false);
    assert.equal(ev.mode, "log");
  });
});

describe("windows and logs: counts only, no personal data", () => {
  test("flush waits for the window, logs one summary plus one line per bucket, then resets", () => {
    let now = Date.UTC(2026, 10, 27, 1, 0, 0);
    const logger = logs();
    const ev = new ShadowEvaluator({ mode: "log", logger, now: () => now, windowMs: 1000 });
    const oid = "00000000-0000-4000-8000-0000000000a1";
    const email = "someone@example.com";
    const ws = new ObjectId().toHexString();
    ev.observe({ surface: "board", cap: CAP.RECORD_EDIT_VALUES, actual: "allow", candidate: "not_found", subject: oid });
    ev.observe({ surface: "people", cap: email, actual: "allow", candidate: "forbidden", subject: email });
    ev.observe({ surface: ws, cap: CAP.BOARD_VIEW, actual: "allow", candidate: "not_found", subject: ws });
    assert.equal(ev.flush(), null);
    now += 1000;
    const snap = ev.flush();
    assert.equal(snap.totals.mismatches, 3);
    assert.equal(logger.lines.length, 4);
    assert.match(logger.lines[0], /^authz_shadow window=2026-11-27T01:00:00\.000Z compared=3 mismatches=3 widenings=0 errors=0 dropped=0$/);
    for (const line of logger.lines) {
      assert.match(line, /^authz_shadow /);
      for (const secret of [oid, email, ws, "example.com", "0000000000a1"]) assert.ok(!line.includes(secret), line);
    }
    assert.ok(logger.lines.includes("authz_shadow window=2026-11-27T01:00:00.000Z surface=board cap=record.editValues code=WOULD_404 n=1 subjects=1"));
    assert.equal(ev.snapshot().totals.compared, 0);
    assert.equal(ev.snapshot().windowStart, new Date(now).toISOString());
    assert.ok(!JSON.stringify(snap).includes(oid));
  });
});

describe("role_based candidate equals the authz foundation under ACCESS_POLICY=role_based", () => {
  const W1 = new ObjectId(), USER = new ObjectId();
  const eq = (a, b) => String(a) === String(b);
  const repos = (role, boards) => {
    const members = role ? [{ workspaceId: W1, userId: USER, role, status: "active" }] : [];
    return {
      memberships: {
        async findActive(ws, uid) { return members.find((m) => eq(m.workspaceId, ws) && eq(m.userId, uid)) || null; },
        async listForUser(uid) { return members.filter((m) => eq(m.userId, uid)); }
      },
      boards: {
        async findById(id) { const b = boards.find((x) => eq(x._id, id)); return b ? { ...b } : null; },
        async workspaceOf(id) { const b = boards.find((x) => eq(x._id, id)); return b ? { _id: b._id, workspaceId: b.workspaceId } : null; },
        async findManyByIds(ids) { return boards.filter((b) => ids.some((id) => eq(id, b._id))).map((b) => ({ ...b, ...(b.source ? { source: { ...b.source } } : {}) })); }
      },
      records: { async findById() { return null; } },
      workspaces: { async findById(id) { return eq(id, W1) ? { _id: id } : null; } }
    };
  };

  test("every role × admin × read-only × capability (session): candidateBoardOutcome = AuthzContext.require", async () => {
    let cells = 0;
    const mismatches = [];
    for (const role of [null, "VIEWER", "MEMBER", "WORKSPACE_ADMIN"]) {
      for (const isSystemAdmin of [false, true]) {
        for (const readOnly of [false, true]) {
          const board = { _id: new ObjectId(), workspaceId: W1, name: "b", columns: [], groups: [], ...(readOnly ? { source: { readOnly: true } } : {}) };
          const access = new Access(repos(role, [board]), { policy: "role_based" });
          const actor = Object.freeze({ userId: USER, kind: "entra", isSystemAdmin });
          for (const cap of ALL_CAPS) {
            const real = await access.require(actor, cap, board._id).then(() => "allow", (e) => outcomeOf(e));
            const cand = candidateBoardOutcome({ cap, isSystemAdmin, membershipRole: role, readOnly });
            cells += 1;
            if (real !== cand) mismatches.push({ role, isSystemAdmin, readOnly, cap, real, cand });
          }
        }
      }
    }
    assert.equal(cells, 4 * 2 * 2 * ALL_CAPS.length);
    assert.deepEqual(mismatches, []);
  });

  test("under development_shared the role_based candidate shows the expected narrowing for a non-member", async () => {
    const board = { _id: new ObjectId(), workspaceId: W1, name: "b", columns: [], groups: [] };
    const access = new Access(repos(null, [board]), { policy: "development_shared" });
    const actor = Object.freeze({ userId: USER, kind: "entra", isSystemAdmin: false });
    const ev = new ShadowEvaluator({ mode: "log" });
    for (const cap of [CAP.BOARD_VIEW, CAP.RECORD_EDIT_VALUES, CAP.WORKSPACE_MEMBERS]) {
      const actual = await access.require(actor, cap, board._id).then(() => "allow", (e) => outcomeOf(e));
      ev.shadow({ surface: "board", cap, actual }, () => candidateBoardOutcome({ cap, membershipRole: null }));
    }
    const s = ev.snapshot();
    // board.view and record.editValues: shared allows, role_based hides. workspace.manageMembers: refused by both (a real row
    // is needed), but shared answers 403 (the board is visible) and role_based 404 (it isn't): still a WOULD_404 mismatch,
    // which the S1b gate's expected-code list has to name.
    assert.deepEqual(s.buckets.map((b) => `${b.cap}|${b.code}`).sort(), ["board.view|WOULD_404", "record.editValues|WOULD_404", "workspace.manageMembers|WOULD_404"]);
    assert.equal(s.totals.compared, 3);
    assert.equal(s.totals.widenings, 0);
  });

  test("roleBasedWorkspaceRole: tokens are never SYSTEM_ADMIN; unknown roles are no role", () => {
    assert.equal(roleBasedWorkspaceRole({ isSystemAdmin: true }), "SYSTEM_ADMIN");
    assert.equal(roleBasedWorkspaceRole({ isSystemAdmin: true, mode: "token" }), null);
    assert.equal(roleBasedWorkspaceRole({ isSystemAdmin: true, membershipRole: "VIEWER", mode: "token" }), "VIEWER");
    assert.equal(roleBasedWorkspaceRole({ membershipRole: "OWNER" }), null);
    assert.equal(candidateBoardOutcome({ cap: CAP.RECORD_CREATE, membershipRole: "WORKSPACE_ADMIN", mode: "token" }), "forbidden");
    assert.equal(candidateBoardOutcome({ cap: CAP.RECORD_VIEW, membershipRole: "VIEWER", mode: "token" }), "allow");
    assert.equal(candidateBoardOutcome({ cap: "no.such.cap" }), "error");
  });
});

describe("worker safety", () => {
  test("the module requires only ./capabilities and node:crypto (no MongoDB driver, no error middleware)", () => {
    const src = require("node:fs").readFileSync(require.resolve("../src/auth/authz-shadow"), "utf8");
    const requires = [...src.matchAll(/require\(("[^"]+")\)/g)].map((m) => JSON.parse(m[1])).sort();
    assert.deepEqual(requires, ["./capabilities", "node:crypto"]);
  });
});
