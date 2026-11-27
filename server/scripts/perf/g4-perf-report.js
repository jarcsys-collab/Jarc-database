// Summarises g4-guard-perf.js results (one or more JSON files) as Markdown: per scenario × writers, the MEDIAN over the
// repetitions of each variant, and the % change of every other variant against the first (the baseline).
//   node scripts/perf/g4-perf-report.js results.json [more.json] [--base base]
const fs = require("fs");
const files = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const baseName = (() => { const i = process.argv.indexOf("--base"); return i > 0 ? process.argv[i + 1] : "base"; })();
const rows = files.flatMap((f) => JSON.parse(fs.readFileSync(f, "utf8")).results);
const med = (xs) => { const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b); if (!s.length) return null; const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const pct = (v, b) => (v == null || !b ? "" : `${v >= b ? "+" : ""}${(((v - b) / b) * 100).toFixed(0)}%`);
const variants = [...new Set(rows.map((r) => r.variant))].sort((a, b) => (a === baseName ? -1 : b === baseName ? 1 : a.localeCompare(b)));
const groups = new Map();
for (const r of rows) { const k = `${r.scenario}|${r.writers}`; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); }
const metric = (rs, f) => med(rs.map(f));
const out = [];
out.push(`| scen | w | variant | n | req/s | p50 ms | p95 ms | p99 ms | err % | tx retries / 100 req | WriteConflict / 100 req | Node CPU % | RSS MB | mongod CPU % | Δ req/s | Δ p95 |`);
out.push(`|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|`);
const order = ["a", "a0", "b", "c", "d", "e", "e2", "f", "g"];
for (const [k, rs] of [...groups].sort((x, y) => { const [sa, wa] = x[0].split("|"), [sb, wb] = y[0].split("|"); return order.indexOf(sa) - order.indexOf(sb) || wa - wb; })) {
  const [scen, w] = k.split("|");
  const per = Object.fromEntries(variants.map((v) => [v, rs.filter((r) => r.variant === v)]).filter(([, x]) => x.length));
  const base = per[baseName];
  for (const [v, x] of Object.entries(per)) {
    const rps = metric(x, (r) => r.rps), p95 = metric(x, (r) => r.p95);
    out.push(`| ${scen} | ${w} | ${v} | ${x.length} | ${rps} | ${metric(x, (r) => r.p50)} | ${p95} | ${metric(x, (r) => r.p99)} | ${(metric(x, (r) => r.errorRate) * 100).toFixed(2)} | ${metric(x, (r) => (100 * r.tx.retries) / Math.max(1, r.total))?.toFixed?.(1)} | ${metric(x, (r) => (100 * r.writeConflicts) / Math.max(1, r.total))?.toFixed?.(1)} | ${metric(x, (r) => r.node.cpuPercentOfCore)} | ${metric(x, (r) => r.node.rssMaxMB)} | ${metric(x, (r) => r.mongodCpuPercentOfCore)} | ${v === baseName || !base ? "" : pct(rps, metric(base, (r) => r.rps))} | ${v === baseName || !base ? "" : pct(p95, metric(base, (r) => r.p95))} |`);
  }
}
process.stdout.write(`${out.join("\n")}\n`);
