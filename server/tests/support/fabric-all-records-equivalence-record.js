// TEST-ONLY TOOL, never run by the suite: records the golden of tests/fabric-all-records-equivalence.test.js from the OLD code.
//
//   node tests/support/fabric-all-records-equivalence-record.js <old server folder> [--write]
//
// <old server folder>: the `server` folder of an export of the baseline commit (3f8c0a4, the accepted production commit before
// the all-records change), e.g. `git archive 3f8c0a4 server/src | tar -x -C <folder>`. If that folder has no node_modules, run
// with NODE_PATH set to this checkout's server/node_modules (both trees must load the same `mongodb` package).
// It runs every case of fabric-all-records-equivalence.js against the OLD src/fabric (in memory: no database, no network) and
// prints a summary; with --write it replaces tests/support/fabric-all-records-equivalence-golden.json.
// The golden holds only hashes (12 hex characters of SHA-256 for the answers, 12 for the database calls) in case order, the
// number of cases and one hash of the case labels: no request, row or value.
// Record again ONLY when the case list or the fixture changes on purpose, and always from the same baseline commit.
const fs = require("fs");
const path = require("path");
const eq = require("./fabric-all-records-equivalence");
const { ExportSlots } = require("../../src/routes/board-export");

const BASELINE = "3f8c0a4";
const GOLDEN = path.join(__dirname, "fabric-all-records-equivalence-golden.json");

async function record(mod, side) {
  const cases = eq.allCases();
  const out = {};
  const routes = await eq.startRoutes(mod, { exportSlots: () => new ExportSlots({ perCaller: 1000, global: 1000 }) });
  try {
    for (const name of eq.NAMES) {
      out[name] = { service: [], routes: [] };
      for (const c of cases[name].service) out[name].service.push(await eq.runServiceCase(mod, c, side));
      for (const c of cases[name].routes) out[name].routes.push(await eq.runRouteCase(routes, c));
    }
  } finally { await routes.close(); }
  const count = Object.values(cases).reduce((n, c) => n + c.service.length + c.routes.length, 0);
  return { baseline: BASELINE, cases: count, labels: eq.labelsHash(cases), hashes: out };
}

if (require.main === module) {
  (async () => {
    const old = process.argv[2];
    if (!old || !fs.existsSync(path.join(old, "src", "fabric", "index.js"))) throw new Error("Give the `server` folder of an export of the baseline commit.");
    const golden = await record(require(path.join(path.resolve(old), "src", "fabric")), "old");
    const flat = Object.values(golden.hashes).flatMap((h) => [...h.service, ...h.routes]);
    console.log(`cases ${golden.cases}, distinct answers ${new Set(flat.map((h) => h.split(".")[0])).size}, distinct call shapes ${new Set(flat.map((h) => h.split(".")[1])).size}, labels ${golden.labels.slice(0, 12)}`);
    if (process.argv.includes("--write")) { fs.writeFileSync(GOLDEN, `${JSON.stringify(golden)}\n`); console.log(`written: ${GOLDEN}`); }
    else console.log(require("crypto").createHash("sha256").update(JSON.stringify(golden)).digest("hex"));
  })().catch((error) => { console.error(error); process.exit(1); });
}

module.exports = { record, GOLDEN, BASELINE };
