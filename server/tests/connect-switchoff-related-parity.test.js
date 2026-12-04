// I-2 (review 32b, probe P4): with the Connect switch OFF, GET /related must answer exactly as production ffd2887 does — the WHOLE
// response, byte for byte: no counts / incomplete / listTruncated / omitted keys, the same column-level partial Mirror values, the
// same per-ID link budget, the same order, full-length names and lists. ffd2887's own related-service.js (and the modules it
// requires) are read from git into server/tmp/ (ignored) and run side by side with this branch's code on the same synthetic data.
// Skipped when git or the commit isn't available.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { ObjectId } = require("mongodb");
const W = require("./support/connect-cleanup-world");
const NEW = require("../src/services/related-service");

const BASE = "ffd2887";
const ROOT = path.join(__dirname, "..", "..");
const OUT = path.join(__dirname, "..", "tmp", `parity-${BASE}-${process.pid}`);
// Paths are repo-relative ("server/src/…", "site/assets/…"); files land at OUT/<repo path>, so `mongodb` resolves from server/.
const show = (rel) => execFileSync("git", ["show", `${BASE}:${rel}`], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
let OLD = null;
function extract() {
  const todo = ["server/src/services/related-service.js"], seen = new Set();
  while (todo.length) {
    const rel = todo.pop();
    if (seen.has(rel)) continue;
    seen.add(rel);
    // "../config" is config/index.js: try the file, then the directory's index.
    let file = rel, text;
    try { text = show(rel); } catch { file = rel.replace(/\.js$/, "/index.js"); text = show(file); seen.add(file); }
    const out = path.join(OUT, ...file.split("/"));
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, text);
    for (const m of text.matchAll(/require\("(\.{1,2}\/[^"]+)"\)/g)) {
      let dep = path.posix.normalize(path.posix.join(path.posix.dirname(file), m[1]));
      if (dep.startsWith("..")) throw new Error(`outside the repository: ${dep}`);
      if (!dep.endsWith(".js")) dep += ".js";
      todo.push(dep);
    }
  }
  return require(path.join(OUT, "server", "src", "services", "related-service.js"));
}

const hex = (id) => id.toHexString();
function world({ perRecord = [3, 150, 2], nameChars = 250, tagRepeat = 200, extraTarget = false } = {}) {
  const target = { _id: new ObjectId(), workspaceId: new ObjectId(), name: "Clients", columns: [{ key: "serial", type: "text" }, { key: "amount", type: "number" }, { key: "tag", type: "text" }, { key: "since", type: "date" }], groups: [{ id: "g1", name: "Key" }] };
  const other = { _id: new ObjectId(), workspaceId: new ObjectId(), name: "Other", columns: [{ key: "serial", type: "text" }], groups: [] };
  const host = { _id: new ObjectId(), workspaceId: new ObjectId(), name: "Orders", columns: [
    { key: "serial", type: "text" }, { key: "client", type: "connect", multiple: true, link: { boardId: hex(target._id) } },
    { key: "total", type: "mirror", mirror: { via: "client", column: "amount", show: "sum" } }, { key: "avg", type: "mirror", mirror: { via: "client", column: "amount", show: "avg" } },
    { key: "n", type: "mirror", mirror: { via: "client", column: "amount", show: "count" } }, { key: "tags", type: "mirror", mirror: { via: "client", column: "tag", show: "list" } },
    { key: "first", type: "mirror", mirror: { via: "client", column: "since", show: "earliest" } }, { key: "grp", type: "mirror", mirror: { via: "client", column: "group", show: "list" } },
    ...(extraTarget ? [{ key: "o", type: "connect", multiple: true, link: { boardId: hex(other._id) } }] : [])
  ], groups: [] };
  const linked = [], hosts = [];
  perRecord.forEach((count, i) => {
    const mine = Array.from({ length: count }, (_, j) => ({ _id: new ObjectId(), boardId: target._id, groupId: "g1", values: { serial: "c".repeat(nameChars), amount: j % 3 ? 1 : "", tag: `t${j}`.repeat(tagRepeat), since: `2026-01-${String((j % 28) + 1).padStart(2, "0")}` }, archived: j % 7 === 3 }));
    linked.push(...mine);
    hosts.push({ _id: new ObjectId(), boardId: host._id, values: { serial: `H${i}`, client: [...mine.map((d) => hex(d._id)), hex(new ObjectId())] } });
  });
  return { target, other, host, hosts, docs: [...linked, ...hosts] };
}
const run = (M, w, opts, ctxOpts, idsOrder) => new M.RelatedService({ repos: { records: W.fakeRecordsRepo(w.docs) }, access: null, relations: null, ...opts })
  .resolve(W.fakeCtx([w.host, w.target, w.other], ctxOpts), w.host, idsOrder || w.hosts.map((h) => hex(h._id)));

describe(`/related with Connect OFF answers exactly as production ${BASE} (I-2)`, () => {
  before(() => { try { OLD = extract(); } catch (e) { if (process.env.PARITY_DEBUG) console.error(e); OLD = null; } });
  after(() => { fs.rmSync(OUT, { recursive: true, force: true }); });

  const scenarios = [
    ["a record over 100 links, long names and list values (P4)", {}, {}],
    ["many links: the 10,000-ID budget runs out part-way (per ID, column-level partial)", { perRecord: [...Array(101).fill(100)], nameChars: 5, tagRepeat: 1 }, {}],
    ["a reader who can't open the linked board", {}, { visible: (b) => b.name === "Orders" }],
    ["a deleted (missing) linked board", { extraTarget: true }, {}],
    ["request order differs from storage order", { perRecord: [1, 2, 3, 4] }, {}, true]
  ];
  for (const [name, w0, ctxOpts, reverse] of scenarios) {
    test(name, async (t) => {
      if (!OLD) return t.skip(`git or ${BASE} not available`);
      const w = world(w0);
      const ids = w.hosts.map((h) => hex(h._id));
      const order = reverse ? [...ids].reverse() : ids;
      const fake = (M) => new M.RelatedService({ repos: { records: W.fakeRecordsRepo(w.docs) }, access: null, relations: null, ...(M === NEW ? { broken: false, archived: false } : {}) })
        .resolve(W.fakeCtx(w0.extraTarget ? [w.host, w.target] : [w.host, w.target, w.other], ctxOpts), w.host, order);
      const before = await fake(OLD), now = await fake(NEW);
      assert.equal(JSON.stringify(now), JSON.stringify(before), "the whole /related answer, byte for byte");
    });
  }

  test("with Connect ON the new behaviour is really in use (so the parity above is not vacuous)", async (t) => {
    if (!OLD) return t.skip(`git or ${BASE} not available`);
    const w = world();
    const on = await run(NEW, w, { broken: true, archived: true });
    assert.ok(on.incomplete && on.counts && on.listTruncated, "per-record completeness, counts and display caps apply while Connect is on");
  });
});
