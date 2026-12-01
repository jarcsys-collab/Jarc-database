// T2 Quick filter counts: GET /boards/:id/records/facets (domain/record-facets.js) on the real app with Entra sign-in and the fake
// MongoDB (synthetic people and data only).
//   - every column type (status, priority, single and multiple dropdown, people, checkbox, date periods, number, text, group), lists
//     counted once per value, blanks (including empty lists), the archived flag;
//   - each column's counts leave out that column's own conditions and EQUAL what the count of records gives for choosing that value
//     (the same server path as the list), with filter + also + search text, "@me", and conditions joined by "or" (never left out);
//   - access (401 / 404), refusals (Connect, Mirror, Files, unknown keys, too many keys, S0-B restricted conditions) that tell a
//     restricted reader nothing more than anyone else, limits, high cardinality (limit + more, search within values), timeout;
//   - the cache: a repeat is served from it, a record change is seen at once, readers with another permission scope (role,
//     restricted columns) or another "@me" never share an entry; the per-person rate limits on facets and counts;
//   - backend hardening: maxTimeMS on the plain list / counts / first position, the search-index ID cap.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { ObjectId } = require("mongodb");
const { startEntraApp, SessionClient } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const F = require("../src/domain/record-filter");
const { FacetCache } = require("../src/services/facet-cache");
const { RecordRepository } = require("../src/repositories/mongo/record-repository");

const COLUMNS = [
  { key: "serial", label: "Item", type: "text", required: true },
  { key: "state", label: "State", type: "status", options: ["Open", "Done", "Waiting"] },
  { key: "prio", label: "Priority", type: "priority" },
  { key: "tags", label: "Tags", type: "dropdown", options: ["Red", "Blue", "Green"], multiple: true },
  { key: "kind", label: "Kind", type: "dropdown", options: ["A", "B"] },
  { key: "owner", label: "Owner", type: "owner" },
  { key: "ok", label: "OK", type: "checkbox" },
  { key: "due", label: "Due", type: "date" },
  { key: "qty", label: "Qty", type: "number" },
  { key: "notes", label: "Notes", type: "text" },
  { key: "grp", label: "Group", type: "group" },
  { key: "docs", label: "Docs", type: "files" }
];
const TYPED = ["state", "prio", "tags", "kind", "owner", "ok", "due", "qty", "notes", "grp"];

function world() {
  const w = { sessions: new Map() };
  w.as = async (p, method, url, body) => {
    if (!w.sessions.has(p.oid)) { const c = new SessionClient(w.app.url, w.app.entra.appOrigin); assert.equal((await c.signIn(p)).status, 201); w.sessions.set(p.oid, c); }
    return w.sessions.get(p.oid).request(method, url, body);
  };
  w.facets = (p, params, board = w.board) => w.as(p, "GET", `/api/v1/boards/${board.id}/records/facets?${new URLSearchParams(Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)])))}`);
  w.setup = async () => {
    w.issuer = await createTokenIssuer();
    const P = w.people = { owner: w.issuer.person("Owner Person", { admin: true }), member: w.issuer.person("Member Person"), viewer: w.issuer.person("Viewer Person"), outsider: w.issuer.person("Outside Person"), both: w.issuer.person("Both Reader") };
    w.app = await startEntraApp({ issuer: w.issuer });
    const ws = w.ws = (await w.as(P.owner, "POST", "/api/v1/workspaces", { name: "Facets" })).body.workspace;
    const target = (await w.as(P.owner, "POST", "/api/v1/workspaces", { name: "Targets" })).body.workspace;
    w.ids = {};
    for (const k of Object.keys(P)) w.ids[k] = (await w.as(P[k], "GET", "/api/v1/me")).body.user.id;
    const member = async (space, who, role) => assert.equal((await w.as(P.owner, "POST", `/api/v1/workspaces/${space.id}/members`, { userId: w.ids[who], role })).status, 201);
    await member(ws, "member", "MEMBER"); await member(ws, "viewer", "VIEWER"); await member(ws, "both", "MEMBER"); await member(target, "both", "VIEWER");
    w.today = F.dayIn();
    const day = (n) => F.addDays(w.today, n);
    const made = await w.as(P.owner, "POST", `/api/v1/workspaces/${ws.id}/boards`, { name: "Facet board", columns: COLUMNS, groups: [{ name: "First" }, { name: "Second" }] });
    assert.equal(made.status, 201, JSON.stringify(made.body).slice(0, 300));
    w.board = made.body.board;
    const g = w.board.groups.map((x) => x.id);
    const me = `user:${w.ids.owner}`, mem = `user:${w.ids.member}`;
    const records = Array.from({ length: 40 }, (_, i) => {
      const values = { serial: `Job ${i}`, state: ["Open", "Done", "Waiting", ""][i % 4], prio: ["Low", "High", ""][i % 3], tags: [["Red"], ["Red", "Blue"], [], ["Green"], ["Blue"]][i % 5], kind: i % 7 === 0 ? "" : ["A", "B"][i % 2], owner: [[me], [mem], [me, mem], []][(i >> 1) % 4], due: [day(0), day(1), day(-1), day(10), day(-40), ""][i % 6], notes: ["north yard", "south yard", "east"][i % 3] };
      if (i % 5 !== 4) values.ok = i % 3 === 0;
      if (i % 5 !== 0) values.qty = (i % 4) * 5;
      return { values, groupId: i % 3 === 2 ? null : g[i % 3], archived: i === 39 };
    });
    const batch = await w.as(P.owner, "POST", `/api/v1/boards/${w.board.id}/records/batch`, { records });
    assert.equal(batch.status, 201, JSON.stringify(batch.body).slice(0, 300));
    w.records = batch.body.items;
    // A Connect board in another workspace (S0-B): "member" can't open it, "both" can.
    w.clients = (await w.as(P.owner, "POST", `/api/v1/workspaces/${target.id}/boards`, { name: "Clients", columns: [{ key: "serial", label: "Client", type: "text", required: true }, { key: "value", label: "Value", type: "number" }] })).body.board;
    w.linked = (await w.as(P.owner, "POST", `/api/v1/workspaces/${ws.id}/boards`, { name: "Linked", columns: [{ key: "serial", label: "Project", type: "text", required: true }, { key: "state", label: "State", type: "status", options: ["Open", "Done"] }] })).body.board;
    const add = async (column) => { const b = (await w.as(P.owner, "GET", `/api/v1/boards/${w.linked.id}`)).body.board; const r = await w.as(P.owner, "POST", `/api/v1/boards/${w.linked.id}/columns`, { expectedVersion: b.version, column }); assert.equal(r.status, 201, JSON.stringify(r.body).slice(0, 300)); };
    await add({ key: "client", label: "Client", type: "connect", link: { boardId: w.clients.id }, multiple: true });
    await add({ key: "total", label: "Total", type: "mirror", mirror: { via: "client", column: "value", show: "sum" } });
    await w.as(P.owner, "POST", `/api/v1/boards/${w.linked.id}/records/batch`, { records: [{ values: { serial: "P1", state: "Open" } }, { values: { serial: "P2", state: "Done" } }] });
  };
  return w;
}

// What choosing `value` in column `key` adds as a condition (the quick panel's rules).
function choice(column, value) {
  if (column.type === "checkbox") return { key: column.key, cmp: value === "true" ? "checked" : "unchecked" };
  if (column.type === "date" && value) return { key: column.key, cmp: "datePreset", values: [value] };
  return { key: column.key, cmp: "in", values: [value] };
}
// The filter without a column's own top-level conditions (an "or" filter keeps everything).
function withoutOwn(filter, key) {
  if (!filter) return null;
  const parts = (filter.rules || []).length + (filter.groups || []).length;
  if (filter.op === "or" && parts > 1) return filter;
  const only = (n) => { const ks = F.rulesIn(n).map((r) => r.key); return ks.length && ks.every((k) => k === key); };
  const rules = (filter.rules || []).filter((r) => r.key !== key), groups = (filter.groups || []).filter((g) => !only(g));
  return rules.length || groups.length ? { op: "and", rules, ...(groups.length ? { groups } : {}) } : null;
}
const andWith = (filter, rule) => (!filter ? { op: "and", rules: [rule] } : filter.op === "or" && ((filter.rules || []).length + (filter.groups || []).length) > 1 ? { op: "and", rules: [rule], groups: [filter] } : { op: "and", rules: [...(filter.rules || []), rule], ...(filter.groups ? { groups: filter.groups } : {}) });

describe("T2 facets API (fake MongoDB)", () => {
  const w = world();
  let svc, reading;
  before(async () => { await w.setup(); svc = w.app.dataLayer.services.records; reading = { me: `user:${w.ids.owner}` }; });
  after(async () => { await w.app?.close(); });
  const bid = () => new ObjectId(w.board.id);
  const enc = (q) => Object.fromEntries(Object.entries(q).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]));
  // Every value's count equals the count of records the same conditions + that value give (the list's own server path).
  async function sweep(conditions = {}) {
    // At most 8 columns per request: two requests cover every type.
    const [a, b] = [await sweepKeys(conditions, TYPED.slice(0, 5)), await sweepKeys(conditions, TYPED.slice(5))];
    assert.equal(a.total, b.total);
    return { ...a, facets: { ...a.facets, ...b.facets } };
  }
  async function sweepKeys({ filter = null, also = null, q } = {}, keys) {
    const res = await svc.facets(bid(), enc({ keys: keys.join(","), filter, also, q }), reading);
    const total = await svc.count(bid(), enc({ filter, also, q }), reading);
    assert.equal(res.total, total.total, "total = the count of records");
    for (const key of keys) {
      const column = COLUMNS.find((c) => c.key === key), values = res.facets[key].values;
      assert.ok(values.length, `${key} has values`);
      for (const { value, count } of values) {
        const f2 = andWith(withoutOwn(filter, key), choice(column, value));
        const expected = (await svc.count(bid(), enc({ filter: f2, also: withoutOwn(also, key), q }), reading)).total;
        assert.equal(count, expected, `${key} = ${JSON.stringify(value)} under ${JSON.stringify({ filter, also, q })}`);
      }
    }
    return res;
  }

  test("every column type: values and counts, lists counted once per value, blanks (empty lists too), archived left out", async () => {
    const res = await sweep();
    assert.equal(res.total, 39, "the archived record is left out");
    const v = (key) => Object.fromEntries(res.facets[key].values.map((x) => [x.value, x.count]));
    assert.equal(v("state")[""], 9); assert.equal(v("state").Open, 10);
    assert.equal(res.facets.state.values[0].value, "", "blank first");
    assert.deepEqual(Object.keys(v("tags")).sort(), ["", "Blue", "Green", "Red"]);
    assert.equal(v("tags")[""], 8, "an empty list is blank");
    assert.equal(v("owner")[""], 9, "nobody assigned ([]) is blank, and choosing Blank finds them");
    assert.equal(v("owner")[`user:${w.ids.owner}`] + v("owner")[`user:${w.ids.member}`] + v("owner")[""], 39 + 10, "two people on a record count once each");
    assert.deepEqual(res.facets.ok.values.map((x) => x.value), ["true", "false"]);
    assert.equal(v("ok").true + v("ok").false, 39, "checkbox: ticked or not");
    assert.equal(v("due").today, 7); assert.equal(v("due")[""], 6); assert.ok(v("due").thisWeek >= v("due").today, "periods overlap (today is in this week)");
    assert.deepEqual(Object.keys(v("qty")).sort(), ["", "0", "10", "15", "5"], "numbers as text, blank for missing");
    assert.deepEqual(Object.keys(v("grp")).sort(), ["", "First", "Second"], "groups by name, blank = no group");
    assert.equal(res.today, w.today);
  });

  test("each column leaves out its own conditions; counts equal the count of records for filter, also, search, @me and OR", async () => {
    const me = "@me";
    await sweep({ filter: { op: "and", rules: [{ key: "state", cmp: "in", values: ["Open", "Done"] }, { key: "owner", cmp: "in", values: [me] }] } });
    await sweep({ filter: { op: "and", rules: [{ key: "tags", cmp: "in", values: ["Red", ""] }, { key: "ok", cmp: "checked" }], groups: [{ op: "or", rules: [{ key: "due", cmp: "datePreset", values: ["today"] }, { key: "due", cmp: "in", values: [""] }] }] } });
    await sweep({ filter: { op: "and", rules: [{ key: "qty", cmp: "gte", values: ["5"] }], groups: [{ op: "or", rules: [{ key: "kind", cmp: "in", values: ["A"] }, { key: "prio", cmp: "in", values: ["High"] }] }] }, also: { op: "and", rules: [{ key: "grp", cmp: "in", values: ["First", ""] }] } });
    await sweep({ filter: { op: "or", rules: [{ key: "state", cmp: "in", values: ["Open"] }, { key: "prio", cmp: "in", values: ["Low"] }] } });
    await sweep({ filter: { op: "and", rules: [{ key: "state", cmp: "notIn", values: [""] }] }, q: "yard" });
  });

  test("own conditions: choosing more values in one column never changes that column's counts; other columns follow", async () => {
    const base = await svc.facets(bid(), enc({ keys: "state,prio" }), reading);
    const narrowed = await svc.facets(bid(), enc({ keys: "state,prio", filter: { op: "and", rules: [{ key: "state", cmp: "in", values: ["Open"] }] } }), reading);
    assert.deepEqual(narrowed.facets.state, base.facets.state, "State's counts ignore State's own choice");
    assert.notDeepEqual(narrowed.facets.prio, base.facets.prio, "Priority's counts follow the State choice");
    assert.equal(narrowed.total, 10);
  });

  test("access: signed out 401, outsider 404, a record ID as board 404; viewers may read", async () => {
    const P = w.people;
    const anon = new SessionClient(w.app.url, w.app.entra.appOrigin);
    assert.equal((await anon.request("GET", `/api/v1/boards/${w.board.id}/records/facets?keys=state`)).status, 401);
    assert.equal((await w.facets(P.outsider, { keys: "state" })).status, 404);
    assert.equal((await w.facets(P.viewer, { keys: "state" }, { id: w.records[0].id })).status, 404);
    const viewer = await w.facets(P.viewer, { keys: "state" });
    assert.equal(viewer.status, 200); assert.equal(viewer.body.total, 39);
  });

  test("refusals: Connect, Mirror, Files, unknown and too many keys, search on several columns, bad limits; S0-B gives a restricted reader nothing more", async () => {
    const P = w.people;
    for (const who of [P.owner, P.member, P.both]) {
      const c = await w.facets(who, { keys: "client" }, w.linked), m = await w.facets(who, { keys: "total" }, w.linked);
      assert.equal(c.status, 400); assert.equal(m.status, 400);
      assert.match(c.body.error.message, /"Client" has no values to count/); assert.equal(JSON.stringify(c.body).includes(w.clients.id), false);
      assert.deepEqual(c.body.error.details, undefined, "the same answer for every reader");
    }
    const owner = await w.facets(P.owner, { keys: "client" }, w.linked), member = await w.facets(P.member, { keys: "client" }, w.linked);
    assert.deepEqual(member.body, owner.body, "a restricted reader gets exactly the answer anyone gets");
    assert.equal((await w.facets(P.owner, { keys: "docs" })).status, 400);
    // A condition on a restricted Connect column: refused for that reader only (S0-B), before any count.
    const onClient = { op: "and", rules: [{ key: "client", cmp: "notEmpty" }] };
    const refused = await w.facets(P.member, { keys: "state", filter: onClient }, w.linked);
    assert.equal(refused.status, 400); assert.equal(refused.body.error.details.reason, "restricted-filter");
    assert.equal((await w.facets(P.both, { keys: "state", filter: onClient }, w.linked)).status, 200, "a reader who can open the linked board may");
    assert.equal((await w.facets(P.owner, { keys: "nope" })).status, 400);
    assert.equal((await w.facets(P.owner, { keys: "state,prio,tags,kind,owner,ok,due,qty,notes" })).status, 400, "9 keys");
    assert.equal((await w.facets(P.owner, { keys: "" })).status, 400);
    assert.equal((await w.facets(P.owner, { keys: "state,prio", search: "Op" })).status, 400);
    for (const limit of ["0", "201", "abc"]) assert.equal((await w.facets(P.owner, { keys: "state", limit })).status, 400, limit);
    assert.equal((await w.facets(P.owner, { keys: "state", sort: "x" })).status, 400, "unknown query field");
    assert.equal((await w.facets(P.owner, { keys: "state", filter: "{bad" })).status, 400);
  });

  test("high cardinality: 5,000 distinct values give the limit and `more`; search finds one inside them", async () => {
    const P = w.people;
    const big = (await w.as(P.owner, "POST", `/api/v1/workspaces/${w.ws.id}/boards`, { name: "Wide", columns: [{ key: "serial", label: "Item", type: "text", required: true }, { key: "code", label: "Code", type: "text" }] })).body.board;
    const records = Array.from({ length: 5000 }, (_, i) => ({ values: { serial: `W${i}`, code: `C-${String(i).padStart(5, "0")}` } }));
    assert.equal((await w.as(P.owner, "POST", `/api/v1/boards/${big.id}/records/batch`, { records })).status, 201);
    const top = await w.facets(P.owner, { keys: "code", limit: "200" }, big);
    assert.equal(top.status, 200); assert.equal(top.body.facets.code.values.length, 200); assert.equal(top.body.facets.code.more, true);
    const dflt = await w.facets(P.owner, { keys: "code" }, big);
    assert.equal(dflt.body.facets.code.values.length, 50, "default limit 50");
    const found = await w.facets(P.owner, { keys: "code", search: "c-04321" }, big);
    assert.deepEqual(found.body.facets.code, { values: [{ value: "C-04321", count: 1 }], more: false });
    const escaped = await w.facets(P.owner, { keys: "code", search: ".*" }, big);
    assert.deepEqual(escaped.body.facets.code.values, [], "search text is literal");
  });

  test("timeout: a count that runs too long is FILTER_TIMEOUT (503)", async () => {
    const repo = w.app.dataLayer.repos.records, original = repo.facets;
    repo.facets = async () => { throw Object.assign(new Error("limit"), { code: 50, codeName: "MaxTimeMSExpired" }); };
    try { const r = await w.facets(w.people.owner, { keys: "state", filter: { op: "and", rules: [{ key: "notes", cmp: "contains", values: ["zz-timeout"] }] } }); assert.equal(r.status, 503); assert.equal(r.body.error.code, "FILTER_TIMEOUT"); }
    finally { repo.facets = original; }
  });

  test("I2: a column that fails is marked failed and the other columns keep their counts; all failing is a clear 503, never a 500", async () => {
    const repo = w.app.dataLayer.repos.records, original = repo.facets;
    const tooLarge = () => Object.assign(new Error("BSONObjectTooLarge"), { code: 10334, codeName: "BSONObjectTooLarge" });
    // The whole request overflows, and so does the notes column alone (the probe's failure); state and qty don't.
    repo.facets = async (boardId, pipeline, opts) => { const branches = Object.keys(pipeline.at(-1).$facet); if (branches.includes("notes")) throw tooLarge(); return original.call(repo, boardId, pipeline, opts); };
    try {
      const r = await w.facets(w.people.owner, { keys: "state,notes,qty" });
      assert.equal(r.status, 200);
      assert.deepEqual(r.body.facets.notes, { values: [], more: false, failed: true });
      assert.ok(r.body.facets.state.values.length && r.body.facets.qty.values.length, "the other columns are counted");
      assert.ok(r.body.total > 0);
      const alone = await w.facets(w.people.owner, { keys: "notes" });
      assert.equal(alone.status, 503); assert.equal(alone.body.error.code, "FACETS_UNAVAILABLE");
      assert.doesNotMatch(JSON.stringify(alone.body), /BSON|10334/, "no database detail in the answer");
    } finally { repo.facets = original; }
  });

  // Review 12b-4: a MongoDB without $toHashedIndexKey refuses the whole aggregation when it is parsed (168 InvalidPipelineOperator,
  // checked on a local 8.0 with an unknown operator), whatever the data. Every column whose branch uses it (all but checkbox
  // and date) then fails on its own, marked failed; checkbox and date columns are still counted; nothing else is affected.
  test("review 12b-4: without $toHashedIndexKey (168) the text / choice columns are marked failed; checkbox and date still count", async () => {
    const repo = w.app.dataLayer.repos.records, original = repo.facets;
    repo.facets = async (boardId, pipeline, opts) => {
      if (JSON.stringify(pipeline).includes("$toHashedIndexKey")) throw Object.assign(new Error("Unrecognized expression '$toHashedIndexKey'"), { code: 168, codeName: "InvalidPipelineOperator" });
      return original.call(repo, boardId, pipeline, opts);
    };
    try {
      const r = await w.facets(w.people.owner, { keys: "state,notes,ok,due", filter: { op: "and", rules: [{ key: "serial", cmp: "contains", values: ["Job 4"] }] } });
      assert.equal(r.status, 200);
      assert.deepEqual([r.body.facets.state.failed, r.body.facets.notes.failed], [true, true]);
      assert.equal(r.body.facets.ok.failed, undefined); assert.equal(r.body.facets.due.failed, undefined);
      assert.ok(r.body.facets.ok.values.length && r.body.facets.due.values.length && r.body.total > 0);
      const alone = await w.facets(w.people.owner, { keys: "notes", filter: { op: "and", rules: [{ key: "serial", cmp: "contains", values: ["Job 4"] }] } });
      assert.equal(alone.status, 503); assert.equal(alone.body.error.code, "FACETS_UNAVAILABLE");
      const count = await w.as(w.people.owner, "GET", `/api/v1/boards/${w.board.id}/records/count`);
      assert.equal(count.status, 200, "counts and lists are unaffected");
    } finally { repo.facets = original; }
  });

  test("review 12b-2: the column-by-column retry shares the request's 8 s budget (it never starts a new one)", async () => {
    const repo = w.app.dataLayer.repos.records, original = repo.facets, budgets = [];
    repo.facets = async (boardId, pipeline, opts) => {
      budgets.push(opts.maxTimeMS);
      if (budgets.length === 1) { await new Promise((r) => setTimeout(r, 700)); throw Object.assign(new Error("BSONObjectTooLarge"), { code: 10334, codeName: "BSONObjectTooLarge" }); }
      return original.call(repo, boardId, pipeline, opts);
    };
    try {
      const r = await w.facets(w.people.owner, { keys: "state,kind,qty", filter: { op: "and", rules: [{ key: "serial", cmp: "contains", values: ["Job 3"] }] } });
      assert.equal(r.status, 200);
      assert.equal(budgets[0], 8000);
      assert.equal(budgets.length, 4, "one whole attempt, then 3 columns");
      assert.ok(budgets.slice(1).every((ms) => ms <= 8000 - 700), `each retry gets only what is left: ${budgets.join(", ")}`);
      assert.ok(budgets.slice(1).every((ms, i, a) => i === 0 || ms <= a[i - 1]), "never more than the previous one");
    } finally { repo.facets = original; }
  });

  test("I2: values longer than 500 characters come back as their first 500 with truncated: true, one count per distinct value", async () => {
    const P = w.people;
    const big = (await w.as(P.owner, "POST", `/api/v1/workspaces/${w.ws.id}/boards`, { name: "Long notes", columns: [{ key: "serial", label: "Item", type: "text", required: true }, { key: "memo", label: "Memo", type: "text" }] })).body.board;
    const head = "n".repeat(600), records = [...Array.from({ length: 3 }, (_, i) => ({ values: { serial: `L${i}`, memo: `${head}-same` } })), { values: { serial: "L3", memo: `${head}-other` } }, { values: { serial: "L4", memo: "short" } }];
    assert.equal((await w.as(P.owner, "POST", `/api/v1/boards/${big.id}/records/batch`, { records })).status, 201);
    const r = await w.facets(P.owner, { keys: "memo", limit: "21" }, big);
    assert.equal(r.status, 200);
    const values = r.body.facets.memo.values;
    assert.deepEqual(values.map((v) => [v.value.length, v.count, Boolean(v.truncated)]), [[500, 3, true], [5, 1, false], [500, 1, true]], "distinct long values stay apart (ties: text before long values, BSON order)");
    assert.ok(JSON.stringify(r.body).length < 4000);
  });

  // Release prep (doc 11): a shortened value can never change what a filter means. Two long values sharing their first 500
  // characters stay two entries (own hash, own count); a cell that IS those 500 characters is a third, choosable entry; a condition
  // is at most 500 characters and matches exactly (never a beginning); a longer one is refused, never cut; Blank is unaffected;
  // a saved view's condition still applies exactly. (Owner decision, release prep: a SAVED filter keeps 500 characters per value,
  // as every release has; an APPLIED one — list, count, Quick counts — takes longer values exactly, see the next test.)
  test("long values: same 500-character beginning → separate entries and counts; conditions stay exact; Blank unaffected; saved views exact", async () => {
    const P = w.people, head = "k".repeat(500), memo = (n) => ({ key: "memo", cmp: "in", values: [n] });
    const made = (await w.as(P.owner, "POST", `/api/v1/workspaces/${w.ws.id}/boards`, { name: "Same beginning", columns: [{ key: "serial", label: "Item", type: "text", required: true }, { key: "memo", label: "Memo", type: "text" }] })).body.board;
    const rows = [["A1", `${head}-alpha`], ["A2", `${head}-alpha`], ["B1", `${head}-beta`], ["E1", head], ["N1", ""], ["N2", undefined]];
    assert.equal((await w.as(P.owner, "POST", `/api/v1/boards/${made.id}/records/batch`, { records: rows.map(([serial, m]) => ({ values: m === undefined ? { serial } : { serial, memo: m } })) })).status, 201);
    const id = new ObjectId(made.id), count = async (filter) => (await svc.count(id, enc({ filter }), reading)).total;
    const r = await w.facets(P.owner, { keys: "memo", limit: "21" }, made);
    assert.equal(r.status, 200);
    const values = r.body.facets.memo.values, long = values.filter((v) => v.truncated), exact = values.filter((v) => v.value === head && !v.truncated);
    assert.deepEqual(values[0], { value: "", count: 2 }, "Blank first, its count unchanged by long values");
    assert.equal(long.length, 2, "two long values with the same beginning are two entries"); assert.ok(long.every((v) => v.value === head && typeof v.hash === "string" && v.hash.length));
    assert.notEqual(long[0].hash, long[1].hash, "each has its own hash");
    assert.deepEqual(long.map((v) => v.count).sort(), [1, 2], "each keeps its own count (never merged into 3)");
    assert.deepEqual(exact, [{ value: head, count: 1 }], "the cell that is exactly the 500 characters is its own, choosable entry");
    assert.equal(values.reduce((n, v) => n + v.count, 0), 6, "every record counted once");
    // Conditions mean exactly what they say: the 500-character text matches only the cell that IS it, never the longer values.
    assert.equal(await count({ op: "and", rules: [memo(head)] }), 1);
    assert.equal(await count({ op: "and", rules: [{ key: "memo", cmp: "notIn", values: [head] }] }), 5);
    assert.equal(await count({ op: "and", rules: [{ key: "memo", cmp: "contains", values: ["kkkk"] }] }), 4, "contains finds the long ones");
    assert.equal(await count({ op: "and", rules: [memo("")] }), 2, "Blank"); assert.equal(await count({ op: "and", rules: [{ key: "memo", cmp: "notIn", values: [""] }] }), 4, "not Blank");
    // An APPLIED condition longer than 500 characters (an older view's long setting) matches exactly, never by its beginning.
    const longCount = await w.as(P.owner, "GET", `/api/v1/boards/${made.id}/records/count?${new URLSearchParams({ filter: JSON.stringify({ op: "and", rules: [memo(`${head}-alpha`)] }) })}`);
    assert.equal(longCount.status, 200); assert.equal(longCount.body.total, 2, "exactly the two -alpha records");
    const board = (await w.as(P.owner, "GET", `/api/v1/boards/${made.id}`)).body.board;
    const refused = await w.as(P.owner, "PATCH", `/api/v1/boards/${made.id}`, { expectedVersion: board.version, savedViews: [{ name: "Too long", state: { view: "table", filter: { op: "and", rules: [memo(`${head}-beta`)] } } }] });
    assert.equal(refused.status, 400, "a saved condition is never cut to 500 characters");
    // A saved view whose condition is the 500-character text: stored as it is, and it still shows exactly that one record.
    const saved = await w.as(P.owner, "PATCH", `/api/v1/boards/${made.id}`, { expectedVersion: board.version, savedViews: [{ name: "Exact", state: { view: "table", filter: { op: "and", rules: [memo(head)] } } }] });
    assert.equal(saved.status, 200, JSON.stringify(saved.body).slice(0, 200));
    const stored = (await w.as(P.owner, "GET", `/api/v1/boards/${made.id}`)).body.board.savedViews.find((v) => v.name === "Exact").state.filter;
    assert.deepEqual(stored.rules[0].values, [head]);
    assert.equal(await count(stored), 1);
    // A Quick count under that saved condition (on another column) counts the same one record.
    const under = await w.facets(P.owner, { keys: "serial", filter: stored }, made);
    assert.equal(under.body.total, 1); assert.deepEqual(under.body.facets.serial.values, [{ value: "E1", count: 1 }]);
    // Searching within the values keeps the long ones apart too.
    const found = await w.facets(P.owner, { keys: "memo", search: "kkk" }, made);
    assert.deepEqual(found.body.facets.memo.values.filter((v) => v.truncated).map((v) => v.hash).sort(), long.map((v) => v.hash).sort());
  });

  // Owner decision (release prep): conditions APPLIED on the server (list, count, Quick counts — the large-board path) match values
  // of 500, 501 and 5,000 characters exactly, within the 6,000-character parameter; an older view's long person setting (stored
  // as text, as every release accepted) is kept as it is and still applies exactly; a SAVED filter keeps the 500 limit.
  test("long applied conditions (500 / 501 / 5,000 characters): list, count and Quick counts exact; older long settings kept", async () => {
    const P = w.people, v500 = "q".repeat(500), v501 = `${v500}x`, v5000 = "z".repeat(5000), name700 = `Legacy ${"n".repeat(693)}`;
    const made = (await w.as(P.owner, "POST", `/api/v1/workspaces/${w.ws.id}/boards`, { name: "Long conditions", columns: [{ key: "serial", label: "Item", type: "text", required: true }, { key: "memo", label: "Memo", type: "text" }, { key: "who", label: "Who", type: "owner" }] })).body.board;
    const rows = [["E500", v500], ["L501a", v501], ["L501b", v501], ["L5000", v5000], ["P5000", `${v5000.slice(0, 4999)}y`], ["S", "short"], ["N", ""]];
    assert.equal((await w.as(P.owner, "POST", `/api/v1/boards/${made.id}/records/batch`, { records: [...rows.map(([serial, memo]) => ({ values: { serial, memo } })), { values: { serial: "WHO", who: name700 } }] })).status, 201);
    const q = (filter, extra = {}) => new URLSearchParams({ filter: JSON.stringify(filter), ...extra });
    const serials = async (filter) => (await w.as(P.owner, "GET", `/api/v1/boards/${made.id}/records?${q(filter, { limit: "50" })}`)).body.items.map((r) => r.values.serial).sort();
    for (const [value, expected] of [[v500, ["E500"]], [v501, ["L501a", "L501b"]], [v5000, ["L5000"]]]) {
      const filter = { op: "and", rules: [{ key: "memo", cmp: "in", values: [value] }] };
      assert.ok(JSON.stringify(filter).length <= 6000);
      assert.deepEqual(await serials(filter), expected, `list, ${value.length} characters`);
      const c = await w.as(P.owner, "GET", `/api/v1/boards/${made.id}/records/count?${q(filter)}`);
      assert.equal(c.status, 200); assert.equal(c.body.total, expected.length, `count, ${value.length} characters`);
      const f = await w.facets(P.owner, { keys: "serial", filter }, made);
      assert.equal(f.status, 200); assert.deepEqual(f.body.facets.serial.values.map((v) => v.value).sort(), expected, `Quick counts, ${value.length} characters`);
      // notIn and contains exact too (no beginning-only match).
      const not = await w.as(P.owner, "GET", `/api/v1/boards/${made.id}/records/count?${q({ op: "and", rules: [{ key: "memo", cmp: "notIn", values: [value] }] })}`);
      assert.equal(not.body.total, 8 - expected.length);
    }
    assert.deepEqual(await serials({ op: "and", rules: [{ key: "memo", cmp: "contains", values: [v5000.slice(0, 4999)] }] }), ["L5000", "P5000"]);
    // Over the 6,000-character parameter: refused (400), never cut.
    const over = await w.as(P.owner, "GET", `/api/v1/boards/${made.id}/records/count?${q({ op: "and", rules: [{ key: "memo", cmp: "in", values: ["w".repeat(6000)] }] })}`);
    assert.equal(over.status, 400);
    // An older view's person setting of 700 characters (text, as releases before T1 stored it): accepted, kept as it is, and its
    // `also` condition (BoardModel.serverQuery) counts exactly the one record.
    const board = (await w.as(P.owner, "GET", `/api/v1/boards/${made.id}`)).body.board;
    const old = await w.as(P.owner, "PATCH", `/api/v1/boards/${made.id}`, { expectedVersion: board.version, savedViews: [{ name: "Older view", state: { view: "table", personFilter: name700 } }] });
    assert.equal(old.status, 200, JSON.stringify(old.body).slice(0, 200));
    assert.equal((await w.as(P.owner, "GET", `/api/v1/boards/${made.id}`)).body.board.savedViews.find((v) => v.name === "Older view").state.personFilter, name700);
    const also = await w.as(P.owner, "GET", `/api/v1/boards/${made.id}/records/count?${new URLSearchParams({ also: JSON.stringify({ op: "and", rules: [{ key: "who", cmp: "in", values: [name700] }] }) })}`);
    assert.equal(also.status, 200); assert.equal(also.body.total, 1);
    // A SAVED filter still keeps 500 characters per value (what older releases can read back).
    const saved = await w.as(P.owner, "PATCH", `/api/v1/boards/${made.id}`, { expectedVersion: (await w.as(P.owner, "GET", `/api/v1/boards/${made.id}`)).body.board.version, savedViews: [{ name: "New long", state: { view: "table", filter: { op: "and", rules: [{ key: "memo", cmp: "in", values: [v501] }] } } }] });
    assert.equal(saved.status, 400);
  });

  // Review 12b: an older column filter answers the same in the browser (small board, BoardModel.matchesColumnFilter) and on the
  // server (large board: the condition serverQuery sends), for short and long values, cells with spaces around them, other case.
  test("older column filters: browser and server agree (equals / contains / is / on; short and 600-character values; spaces around cells)", async () => {
    const P = w.people, { loadBrowser } = require("./support/browser-model"), plain = (v) => JSON.parse(JSON.stringify(v)), ME = `user:${w.ids.owner}`;
    const L = "Ab.*(c)+?[x] ".repeat(50).slice(0, 600).trim(), S = "North yard";
    const cells = [L, L.toUpperCase(), ` ${L}`, `${L} `, `pre ${L} post`, S, ` ${S}`, `${S} `, S.toLowerCase(), `${S} 2`, "", "2026-01-05", " 2026-01-05"];
    const made = (await w.as(P.owner, "POST", `/api/v1/workspaces/${w.ws.id}/boards`, { name: "Older column filters", columns: [{ key: "serial", label: "Item", type: "text", required: true }, { key: "memo", label: "Memo", type: "text" }] })).body.board;
    assert.equal((await w.as(P.owner, "POST", `/api/v1/boards/${made.id}/records/batch`, { records: cells.map((memo, i) => ({ values: { serial: `C${i}`, memo } })) })).status, 201);
    const { window } = loadBrowser();
    const m = new window.BoardModel(new window.StorageService(new window.LocalAsyncAdapter())); await m.init();
    m.screen = "board"; m.currentBoardId = m.workspace.boards[0].id; m.me = ME;
    m.board.columns = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "memo", label: "Memo", type: "text" }];
    m.board.records = cells.map((memo, i) => ({ id: `r${i}`, serial: `C${i}`, memo }));
    let checked = 0;
    for (const op of ["equals", "contains", "in", "on"]) for (const value of [L, S, ` ${S}`, `${S} `, "2026-01-05", L.toLowerCase()]) {
      m.setViewFilter(null); m.columnFilter = { key: "memo", op, value };
      const browser = plain(m.visibleRows.map((r) => r.serial).sort());
      const q = m.serverQuery();
      const params = new URLSearchParams({ also: JSON.stringify(q.also), limit: "50" });
      const list = await w.as(P.owner, "GET", `/api/v1/boards/${made.id}/records?${params}`);
      assert.equal(list.status, 200, `${op} ${value.length}`);
      assert.deepEqual(list.body.items.map((r) => r.values.serial).sort(), browser, `${op} "${value.slice(0, 20)}" (${value.length} characters): browser = server`);
      checked += 1;
    }
    assert.equal(checked, 24);
    m.columnFilter = null;
  });

  // Atlas Flex: allowDiskUse is NOT assumed to work. A server that refuses the option itself (simulated: Atlas answers
  // AtlasError 8000 naming it) gets the same aggregation once more without it, and the option is not sent again; a column that
  // then needs more memory than allowed (292) fails alone; the others are counted; no request loops.
  test("allowDiskUse refused by the server (AtlasError 8000): asked again once without it; a column over the memory limit fails alone", async () => {
    const repo = w.app.dataLayer.repos.records, coll = repo.collection, original = coll.aggregate, calls = [];
    const refusal = () => Object.assign(new Error("allowDiskUse is not allowed in this atlas tier"), { code: 8000, codeName: "AtlasError" });
    const memory = () => Object.assign(new Error("Exceeded memory limit for $group, but didn't allow external spilling; pass allowDiskUse:true to opt in."), { code: 292, codeName: "QueryExceededMemoryLimitNoDiskUseAllowed" });
    coll.aggregate = function (stages, options = {}) {
      const branches = Object.keys(stages.at(-1)?.$facet || {}); calls.push({ branches, disk: options.allowDiskUse === true });
      if (options.allowDiskUse) return { toArray: async () => { throw refusal(); } };
      if (branches.includes("notes")) return { toArray: async () => { throw memory(); } };
      return original.call(this, stages, options);
    };
    try {
      const r = await w.facets(w.people.owner, { keys: "state,notes,qty", filter: { op: "and", rules: [{ key: "serial", cmp: "contains", values: ["Job 1"] }] } });
      assert.equal(r.status, 200);
      assert.deepEqual(r.body.facets.notes, { values: [], more: false, failed: true }, "the column over the memory limit fails alone");
      assert.ok(r.body.facets.state.values.length && r.body.facets.qty.values.length, "the other columns are counted");
      // 1 refused (with the option) + 1 whole request without it (292) + 3 columns one by one: bounded, never a loop.
      assert.deepEqual(calls.map((c) => c.disk), [true, false, false, false, false]);
      assert.equal(repo.diskUseRefused, true);
      calls.length = 0;
      const again = await w.facets(w.people.owner, { keys: "state", filter: { op: "and", rules: [{ key: "serial", cmp: "contains", values: ["Job 2"] }] } });
      assert.equal(again.status, 200); assert.ok(again.body.facets.state.values.length);
      assert.deepEqual(calls.map((c) => c.disk), [false], "the option isn't sent again once refused");
      // Any other database error is not mistaken for a refusal of the option (thrown as before: one column → a clear 503).
      calls.length = 0; delete repo.diskUseRefused;
      coll.aggregate = function (stages, options = {}) { calls.push({ disk: options.allowDiskUse === true }); return { toArray: async () => { throw Object.assign(new Error("boom"), { code: 11600, codeName: "InterruptedAtShutdown" }); } }; };
      const failing = await w.facets(w.people.owner, { keys: "state", filter: { op: "and", rules: [{ key: "serial", cmp: "contains", values: ["Job 3"] }] } });
      assert.equal(failing.status, 503); assert.deepEqual(calls.map((c) => c.disk), [true], "one attempt, no retry without the option");
      assert.equal(repo.diskUseRefused, undefined);
    } finally { coll.aggregate = original; delete repo.diskUseRefused; }
  });

  test("cache: a repeat is served from it; a record change is seen at once; other permission scopes and other @me never share", async () => {
    const P = w.people, q = { keys: "state,owner", filter: { op: "and", rules: [{ key: "notes", cmp: "contains", values: ["yard"] }] } };
    // Whether an answer came from the cache is read from the cache's own counters: the response no longer says (review 12 minor 2).
    const hits = () => svc.facetCache.stats.hits, served = async (fn) => { const h = hits(); const r = await fn(); return { r, fromCache: hits() > h }; };
    const one = await served(() => w.facets(P.owner, q)), two = await served(() => w.facets(P.owner, q));
    const first = one.r, again = two.r;
    assert.equal(one.fromCache, false); assert.equal(two.fromCache, true); assert.deepEqual(again.body, first.body);
    assert.equal("cached" in first.body || "cached" in again.body, false, "the response never says whether someone else asked the same");
    // Isolation: the same request by a MEMBER and by a VIEWER (other role = other scope) is computed for each, never reused.
    const asMember = await served(() => w.facets(P.member, q)), asViewer = await served(() => w.facets(P.viewer, q));
    assert.equal(asMember.fromCache, false, "member: own entry"); assert.equal(asViewer.fromCache, false, "viewer: own entry");
    assert.equal((await served(() => w.facets(P.member, q))).fromCache, true);
    // "@me": each reader's own records, never someone else's cached answer.
    const mine = { keys: "state", filter: { op: "and", rules: [{ key: "owner", cmp: "in", values: ["@me"] }] } };
    const a = await w.facets(P.owner, mine), bServed = await served(() => w.facets(P.both, mine)), b = bServed.r;
    assert.equal(bServed.fromCache, false); assert.notEqual(a.body.total, b.body.total, "owner has records, Both Reader none");
    assert.equal(b.body.total, 0);
    // A record change: the next request recounts (the board's change stamp moved) and shows it.
    const rec = w.records.find((r) => r.values.state === "Waiting" && /yard/.test(r.values.notes));
    const boardEntries = () => [...svc.facetCache.entries.values()].filter((e) => e.boardId === w.board.id).length;
    assert.ok(boardEntries() > 0);
    const patched = await w.as(P.owner, "PATCH", `/api/v1/records/${rec.id}`, { expectedVersion: rec.version, values: { state: "Open" } });
    assert.equal(patched.status, 200, JSON.stringify(patched.body).slice(0, 200));
    assert.equal(boardEntries(), 0, "a record write in this process drops the board's cached counts at once (invalidate; the stamp stays)");
    rec.version = patched.body.record.version;
    const afterServed = await served(() => w.facets(P.owner, q)), after = afterServed.r;
    assert.equal(afterServed.fromCache, false, "recounted after the change");
    const n = (body, value) => body.facets.state.values.find((x) => x.value === value)?.count || 0;
    assert.equal(n(after.body, "Open"), n(first.body, "Open") + 1); assert.equal(n(after.body, "Waiting"), n(first.body, "Waiting") - 1);
    // Concurrent writes and counts: once settled, the counts agree with the count of records.
    const others = w.records.filter((r) => r.values.state === "Done").slice(0, 3);
    await Promise.all([...others.map(async (r) => { const res = await w.as(P.owner, "PATCH", `/api/v1/records/${r.id}`, { expectedVersion: r.version, values: { state: "Waiting" } }); r.version = res.body.record.version; }), w.facets(P.owner, { keys: "state" }), w.facets(P.owner, { keys: "state" })]);
    const settled = await w.facets(P.owner, { keys: "state" });
    for (const { value, count } of settled.body.facets.state.values) assert.equal(count, (await svc.count(bid(), enc({ filter: { op: "and", rules: [{ key: "state", cmp: "in", values: [value] }] } }), reading)).total, value);
  });

  test("the cache key carries the permission scope and the reader only where @me is used (service level)", async () => {
    const cache = svc.facetCache, before = cache.entries.size;
    await svc.facets(bid(), enc({ keys: "kind" }), { ...reading, scope: "MEMBER|" });
    await svc.facets(bid(), enc({ keys: "kind" }), { ...reading, scope: "MEMBER|client" });
    await svc.facets(bid(), enc({ keys: "kind" }), { me: `user:${w.ids.member}`, scope: "MEMBER|" });
    assert.equal(cache.entries.size, before + 2, "another scope = another entry; another reader without @me = the same entry");
    const h = cache.stats.hits, r = await svc.facets(bid(), enc({ keys: "kind" }), { me: `user:${w.ids.member}`, scope: "MEMBER|" });
    assert.equal(cache.stats.hits, h + 1); assert.equal("cached" in r, false);
  });

  test("live change events (other server instances' writes) drop the board's cached counts; observing never starts the stream", async () => {
    const { ActivityStream } = require("../src/realtime/activity-stream");
    const cache = new FacetCache(), board = new ObjectId(), other = new ObjectId(), t = Date.now();
    cache.set("k1", { boardId: board, stamp: "s", value: { n: 1 } }); cache.set("k2", { boardId: other, stamp: "s", value: { n: 2 } });
    const docs = [{ _id: new ObjectId(), action: "record.updated", boardId: board, createdAt: new Date(t + 50) }, { _id: new ObjectId(), action: "board.updated", boardId: other, createdAt: new Date(t + 60) }];
    const stream = new ActivityStream({ activities: { listSince: async () => docs }, logger: { error() {} }, now: () => new Date(t) });
    stream.observe((events) => { for (const e of events) if (e.boardId && /^record/.test(e.action || "")) cache.invalidate(e.boardId); });
    assert.equal(stream.timer, null, "an observer alone doesn't start polling");
    const stop = stream.subscribe({ deliver: async () => {}, close() {} });
    await stream.poll(); stop();
    assert.equal(cache.entries.has("k1"), false, "the changed board's entry is gone");
    assert.equal(cache.entries.has("k2"), true, "other boards (and non-record changes) keep theirs");
    assert.match(require("fs").readFileSync(require("path").join(__dirname, "../src/app.js"), "utf8"), /stream\.observe\(\(events\) => \{ for \(const e of events\) if \(e\.boardId && \/\^record\/\.test\(e\.action \|\| ""\)\) facetCache\.invalidate\(e\.boardId\)/, "the app wires it");
  });

  test("FacetCache: TTL, change stamp, invalidate, size bound", () => {
    let t = 0; const c = new FacetCache({ ttlMs: 1000, maxEntries: 2, now: () => t });
    c.set("a", { boardId: "b1", stamp: "s1", value: { n: 1 } });
    assert.deepEqual(c.get("a", "s1"), { n: 1 });
    assert.equal(c.get("a", "s2"), null, "another stamp: stale");
    c.set("a", { boardId: "b1", stamp: "s1", value: { n: 1 } }); t = 1001; assert.equal(c.get("a", "s1"), null, "expired");
    t = 0; c.set("a", { boardId: "b1", stamp: "s", value: 1 }); c.set("b", { boardId: "b2", stamp: "s", value: 2 }); c.set("c", { boardId: "b2", stamp: "s", value: 3 });
    assert.equal(c.entries.size, 2); assert.equal(c.get("a", "s"), null, "oldest dropped");
    c.invalidate("b2"); assert.equal(c.entries.size, 0);
    assert.equal(c.bytes, 0, "the byte count follows every removal");
  });

  test("I1: FacetCache keeps to its byte budget; an oversized answer is never kept; the default bounds hold 500 worst-case answers", () => {
    const c = new FacetCache({ maxEntries: 500, maxBytes: 10000, maxEntryBytes: 3000 });
    const answer = (n) => ({ total: 1, facets: { notes: { values: [{ value: "x".repeat(n), count: 1 }], more: false } } });
    assert.equal(c.set("big", { boardId: "b", stamp: "s", value: answer(5000) }), false, "over the per-entry cap: not cached");
    assert.equal(c.entries.size, 0); assert.equal(c.stats.skipped, 1);
    for (let i = 0; i < 20; i += 1) c.set(`k${i}`, { boardId: "b", stamp: "s", value: answer(2000) });
    assert.ok(c.bytes <= 10000, `${c.bytes} bytes kept`); assert.equal(c.entries.size, 4, "oldest dropped to stay within the budget");
    assert.ok(c.get("k19", "s") && !c.get("k0", "s"));
    c.set("k19", { boardId: "b", stamp: "s", value: answer(10) }); assert.equal(c.bytes, [...c.entries.values()].reduce((n, e) => n + e.bytes, 0), "replacing an entry counts it once");
    c.clear(); assert.equal(c.bytes, 0);
    // The defaults: 32 MB in all and 1 MB per answer. A worst-case answer now (8 columns x 200 values x 500 characters, the
    // truncation of record-facets.js) fits, and 500 of them stay within 32 MB, not the ~8 GB the review measured.
    const d = new FacetCache(), worst = { total: 1, facets: Object.fromEntries(Array.from({ length: 8 }, (_, k) => [`c${k}`, { values: Array.from({ length: 200 }, (_, i) => ({ value: `${i}`.padEnd(500, "y"), count: 99999, truncated: true })), more: true }])) };
    assert.ok(FacetCache.sizeOf(worst) < d.maxEntryBytes, `${FacetCache.sizeOf(worst)} bytes`);
    for (let i = 0; i < 500; i += 1) d.set(`w${i}`, { boardId: "b", stamp: "s", value: worst });
    assert.ok(d.bytes <= 32 * 1024 * 1024); assert.ok(d.entries.size < 500, `${d.entries.size} kept`);
  });

  test("I3: at most 2 Quick counts run at once per person; more wait in line (up to 4), beyond that 429 + Retry-After; others unaffected", async () => {
    const P = w.people, repo = w.app.dataLayer.repos.records, original = repo.facets;
    w.app.dataLayer.services.records.facetCache.clear();
    let running = 0, peak = 0; const gates = [];
    repo.facets = async (...args) => { running += 1; peak = Math.max(peak, running); await new Promise((r) => gates.push(r)); try { return await original.apply(repo, args); } finally { running -= 1; } };
    try {
      // Different conditions each time, so no answer comes from the cache.
      const ask = (i, who = P.member) => w.facets(who, { keys: "kind", filter: { op: "and", rules: [{ key: "notes", cmp: "notContains", values: [`i3-${i}`] }] } });
      const burst = Array.from({ length: 8 }, (_, i) => ask(i));
      for (let i = 0; i < 50 && gates.length < 2; i += 1) await new Promise((r) => setTimeout(r, 20));
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(running, 2, "two run; the rest wait or are refused");
      const other = ask(99, P.owner); // someone else still gets a slot
      for (let i = 0; i < 50 && gates.length < 3; i += 1) await new Promise((r) => setTimeout(r, 20));
      assert.equal(running, 3, "another person is not held up");
      const release = setInterval(() => gates.splice(0).forEach((g) => g()), 20);
      const codes = (await Promise.all(burst)).map((r) => r.status);
      assert.equal((await other).status, 200);
      clearInterval(release);
      assert.equal(codes.filter((c) => c === 200).length, 6, `2 running + 4 in line answered: ${codes}`);
      const refused = (await Promise.all(burst)).filter((r) => r.status === 429);
      assert.equal(refused.length, 2); assert.equal(refused[0].headers.get("retry-after"), "3"); assert.equal(refused[0].body.error.code, "RATE_LIMITED");
      assert.ok(peak <= 3, `peak ${peak}: never more than 2 for one person (+1 for the other)`);
    } finally { repo.facets = original; }
  });

  test("I3: inFlightLimiter — per-key and global caps, a bounded wait, release frees the next in line, a double release counts once", async () => {
    const { inFlightLimiter } = require("../src/routes/in-flight");
    const lim = inFlightLimiter({ perKey: 2, global: 3, queueMs: 60, maxQueuedPerKey: 1, maxQueued: 2 });
    const a1 = await lim("a"), a2 = await lim("a");
    assert.ok(a1 && a2);
    const a3 = lim("a"); // waits
    assert.equal(await lim("a"), null, "a's line is full: refused at once");
    const b1 = await lim("b"); assert.ok(b1, "global 3: b gets the third slot");
    const c1 = lim("c"); // waits on the global cap
    assert.deepEqual(lim.stats(), { running: 3, queued: 2, people: 2 });
    assert.equal(await lim("d"), null, "the whole line is full");
    a1(); a1();
    const got = await Promise.race([a3, c1.then(() => "c")]);
    assert.equal(typeof got, "function", "the oldest in line that fits (a) takes the freed slot");
    assert.equal(lim.stats().running, 3, "a double release counted once");
    assert.equal(await c1, null, "c waited 60 ms without a slot: refused");
    got(); a2(); b1();
    assert.deepEqual(lim.stats(), { running: 0, queued: 0, people: 0 });
  });

  test("rate limits: facets 40 and counts 120 per person per 10 s (429), other people unaffected", async () => {
    const P = w.people;
    const facetCodes = await Promise.all(Array.from({ length: 45 }, () => w.facets(P.viewer, { keys: "kind" }).then((r) => r.status)));
    assert.ok(facetCodes.includes(429), "facets limited"); assert.ok(facetCodes.filter((s) => s === 200).length <= 40);
    assert.equal((await w.facets(P.member, { keys: "kind" })).status, 200, "someone else is not limited");
    const counts = await Promise.all(Array.from({ length: 125 }, () => w.as(P.viewer, "GET", `/api/v1/boards/${w.board.id}/records/count`)));
    const countCodes = counts.map((r) => r.status);
    assert.ok(countCodes.includes(429), "counts limited"); assert.ok(countCodes.filter((s) => s === 200).length <= 120);
    // T3: a 429 says when to ask again (the browser waits 3 s and asks once more: ResourceApiAdapter.budgeted).
    const limited = counts.find((r) => r.status === 429);
    assert.equal(limited.headers.get("retry-after"), "3"); assert.equal(limited.body.error.code, "RATE_LIMITED");
  });
});

describe("T2 backend hardening (audit 03 §6)", () => {
  test("maxTimeMS on the plain list page, active and group counts, first position", async () => {
    const seen = [];
    const collection = { find: (q, o) => { seen.push(["find", o]); return { toArray: async () => [] }; }, findOne: async (q, o) => { seen.push(["findOne", o]); return null; }, countDocuments: async (q, o) => { seen.push(["count", o]); return 0; } };
    const repo = new RecordRepository({ collection: () => collection });
    await repo.listPage(new ObjectId(), { sort: { field: "position", dir: "asc" }, limit: 10 });
    await repo.countActive(new ObjectId()); await repo.countInGroups(new ObjectId(), ["g1"]); await repo.firstPosition(new ObjectId());
    assert.deepEqual(seen.map(([k, o]) => [k, o?.maxTimeMS > 0]), [["find", true], ["count", true], ["count", true], ["findOne", true]]);
  });
  test("search index: at most 5,000 matching IDs go into the query; more reads the cells instead", async () => {
    const { RecordService } = require("../src/services/record-service");
    const board = { _id: new ObjectId(), columns: [{ key: "serial", label: "Item", type: "text" }] };
    for (const [n, inQuery] of [[3, true], [5001, false]]) {
      let asked = null;
      const svc = new RecordService({ repos: {}, searchIndex: { active: true, boardIds: async (id, pattern, o) => { asked = o.limit; return Array.from({ length: n }, () => new ObjectId()); } } });
      const parts = await svc.filterParts(board, { filter: null, also: null, q: "abc", archived: false });
      assert.equal(asked, 5001, "asks for one more than the cap");
      assert.equal(parts.some((p) => p._id?.$in), inQuery, `${n} IDs`);
      assert.ok(parts.some((p) => p.$or), "the live check on the cells is always there");
    }
  });
  test("\"\" in is / is not means an empty cell, empty lists included (the browser's reading)", () => {
    const b = { columns: [{ key: "owner", label: "Owner", type: "owner" }] };
    assert.deepEqual(F.filterQuery({ op: "and", rules: [{ key: "owner", cmp: "in", values: [""] }] }, b), { "values.owner": { $in: ["", null, []] } });
    assert.deepEqual(F.filterQuery({ op: "and", rules: [{ key: "owner", cmp: "notIn", values: [""] }] }, b), { "values.owner": { $nin: ["", null, []] } });
  });
});

void crypto;
