// Summarises g4-guard-perf.js results (one or more JSON files, local or staging) as Markdown: per scenario × writers, the
// MEDIAN over the repetitions of each variant, and the % change of every other variant against the baseline. Queue wait comes
// from the server's D7 registry ("n/a" for a checkout without it). Error codes are summed over the repetitions.
//   node scripts/perf/g4-perf-report.js results.json [more.json] [--base base] [--json summary.json]
const fs = require("fs");
const argv = process.argv.slice(2);
const optOf = (name) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : null; };
const files = argv.filter((a, i) => !a.startsWith("--") && !["--base", "--json"].includes(argv[i - 1]));
const baseName = optOf("base") || "base";
const docs = files.map((f) => JSON.parse(fs.readFileSync(f, "utf8")));
const rows = docs.flatMap((d) => d.results);
const med = (xs) => { const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b); if (!s.length) return null; const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const fix = (v, d = 1) => (v == null ? "n/a" : Number(v.toFixed(d)));
const pct = (v, b) => (v == null || !b ? "" : `${v >= b ? "+" : ""}${(((v - b) / b) * 100).toFixed(0)}%`);
const variants = [...new Set(rows.map((r) => r.variant))].sort((a, b) => (a === baseName ? -1 : b === baseName ? 1 : a.localeCompare(b)));
const groups = new Map();
for (const r of rows) { const k = `${r.scenario}|${r.writers}`; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); }
const metric = (rs, f) => med(rs.map((r) => { try { return f(r); } catch { return null; } }));
const order = ["a", "a0", "b", "c", "d", "e", "e2", "f0", "f", "g", "h"];
const rank = (scen) => { const [id, ds] = scen.split(":"); return order.indexOf(id) * 1000 + (ds ? 100 + (parseInt(ds.slice(1), 10) || 0) : 0); };
const out = [], summary = [];
if (docs.length) {
  const m = docs[0].meta || {};
  out.push(`Runs: ${docs.map((d) => `${d.meta?.run || "?"} (${d.meta?.target?.remote ? `remote ${d.meta.target.host}` : "local"}, ${d.meta?.started} → ${d.meta?.finished || "unfinished"})`).join("; ")}. Cells ${m.durationMs} ms after ${m.warmupMs} ms warm-up; quiet ${m.quietMs ?? 0} ms. Variant order per repetition: ${(m.order || []).map((o) => o.join(",")).join(" / ") || "n/a"}.`);
  out.push("");
}
out.push(`| scen | w | variant | n | req/s | p50 ms | p95 ms | p99 ms | err % | timeouts | tx retries / 100 req | WriteConflict / 100 req | queue wait p50 / p95 / max ms | queue timeouts | Node CPU % | RSS MB | mongod CPU % | Δ req/s | Δ p95 | errors (sum) |`);
out.push(`|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|`);
for (const [k, rs] of [...groups].sort((x, y) => { const [sa, wa] = x[0].split("|"), [sb, wb] = y[0].split("|"); return rank(sa) - rank(sb) || wa - wb; })) {
  const [scen, w] = k.split("|");
  const per = Object.fromEntries(variants.map((v) => [v, rs.filter((r) => r.variant === v)]).filter(([, x]) => x.length));
  const base = per[baseName];
  for (const [v, x] of Object.entries(per)) {
    const rps = metric(x, (r) => r.rps), p95 = metric(x, (r) => r.p95);
    const hasWrites = x.some((r) => r.writes);
    const q = hasWrites ? `${fix(metric(x, (r) => r.writes?.queueWait?.p50Ms))} / ${fix(metric(x, (r) => r.writes?.queueWait?.p95Ms))} / ${fix(metric(x, (r) => r.writes?.queueWait?.maxMs))}` : "n/a";
    const errors = {}; for (const r of x) for (const [code, n] of Object.entries(r.errors || {})) errors[code] = (errors[code] || 0) + n;
    const row = {
      scenario: scen, writers: Number(w), variant: v, n: x.length, rps, p50: metric(x, (r) => r.p50), p95, p99: metric(x, (r) => r.p99), errorRate: metric(x, (r) => r.errorRate),
      timeouts: metric(x, (r) => r.timeouts), txRetriesPer100: metric(x, (r) => (100 * r.tx.retries) / Math.max(1, r.total)), writeConflictsPer100: metric(x, (r) => (100 * r.writeConflicts) / Math.max(1, r.total)),
      queueWait: hasWrites ? { p50Ms: metric(x, (r) => r.writes?.queueWait?.p50Ms), p95Ms: metric(x, (r) => r.writes?.queueWait?.p95Ms), maxMs: metric(x, (r) => r.writes?.queueWait?.maxMs) } : null,
      queueTimeouts: hasWrites ? metric(x, (r) => r.writes?.queueTimeouts) : null, nodeCpu: metric(x, (r) => r.node.cpuPercentOfCore), rssMaxMB: metric(x, (r) => r.node.rssMaxMB),
      mongodCpu: metric(x, (r) => r.mongodCpuPercentOfCore), deltaRps: v === baseName || !base ? null : pct(rps, metric(base, (r) => r.rps)), deltaP95: v === baseName || !base ? null : pct(p95, metric(base, (r) => r.p95)), errors,
      ...(x[0].tokenReads ? { tokenReadsP95: metric(x, (r) => r.tokenReads.p95), tokenReadsRps: metric(x, (r) => r.tokenReads.rps) } : {}),
      ...(x[0].conversion ? { conversionDoneSeconds: metric(x, (r) => r.conversion.doneSeconds), overlapSeconds: metric(x, (r) => r.conversion.overlapSeconds) } : {}),
      ...(x[0].edits ? { unrelatedOk: metric(x, (r) => r.edits.unrelatedOk), conversionConflicts: metric(x, (r) => r.edits.conversionConflicts), retries: metric(x, (r) => r.edits.retries), genuineConflicts: metric(x, (r) => r.edits.pairs?.genuineConflicts ?? null), pairRounds: metric(x, (r) => r.edits.pairs?.rounds ?? null), pairBothSaved: metric(x, (r) => r.edits.pairs?.bothSaved ?? null) } : {}),
      ...(x[0].edits && x.some((r) => r.writes?.engine) ? { engineTxRetries: metric(x, (r) => r.writes.engine.txRetries), engineTxRetriesMax: Math.max(...x.map((r) => r.writes?.engine?.txRetries ?? 0)), engineBatchRetries: metric(x, (r) => r.writes.engine.batchRetries), engineRequeues: metric(x, (r) => r.writes.engine.batchRequeues), engineAttemptsP95: metric(x, (r) => r.writes.engine.attemptsP95), engineAttemptsMax: Math.max(...x.map((r) => r.writes?.engine?.attemptsMax ?? -Infinity)) } : {})
    };
    summary.push(row);
    out.push(`| ${scen} | ${w} | ${v} | ${x.length} | ${rps} | ${row.p50} | ${p95} | ${row.p99} | ${fix((row.errorRate ?? 0) * 100, 2)} | ${row.timeouts ?? 0} | ${fix(row.txRetriesPer100)} | ${fix(row.writeConflictsPer100)} | ${q} | ${row.queueTimeouts ?? "n/a"} | ${row.nodeCpu} | ${row.rssMaxMB} | ${row.mongodCpu ?? "n/a"} | ${row.deltaRps ?? ""} | ${row.deltaP95 ?? ""} | ${Object.entries(errors).map(([c, n]) => `${c}×${n}`).join(", ")} |`);
  }
}
const extras = summary.filter((r) => r.tokenReadsP95 != null || r.conversionDoneSeconds != null);
if (extras.length) {
  out.push("", "| scen | w | variant | token reads req/s | token reads p95 ms | conversion done s | writes overlapping the conversion s | unrelated edits saved | conversion-induced 409 | retries | genuine 409 / pair rounds (both saved) | engine tx re-runs (median / max) | engine batch retries · re-queues | attempts per batch p95 / max |", "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
  const fin = (v) => (v == null || v === -Infinity ? "n/a" : v === Infinity ? ">16" : v);
  for (const r of extras) out.push(`| ${r.scenario} | ${r.writers} | ${r.variant} | ${r.tokenReadsRps ?? ""} | ${r.tokenReadsP95 ?? ""} | ${r.conversionDoneSeconds ?? ""} | ${r.overlapSeconds ?? ""} | ${r.unrelatedOk ?? ""} | ${r.conversionConflicts ?? ""} | ${r.retries ?? ""} | ${r.genuineConflicts == null ? "" : `${r.genuineConflicts} / ${r.pairRounds} (${r.pairBothSaved})`} | ${r.engineTxRetries == null ? "" : `${r.engineTxRetries} / ${r.engineTxRetriesMax}`} | ${r.engineTxRetries == null ? "" : `${fin(r.engineBatchRetries)} · ${fin(r.engineRequeues)}`} | ${r.engineTxRetries == null ? "" : `${fin(r.engineAttemptsP95)} / ${fin(r.engineAttemptsMax)}`} |`);
}
process.stdout.write(`${out.join("\n")}\n`);
const jsonOut = optOf("json");
if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify({ base: baseName, files, rows: summary }, null, 1));
