// Offline what-if for jittered pins (Habitaclia): replace the far-pin penalty by a ring-shaped term and re-rank a dump.
//   node runs/r7-sim-jitter.mjs runs/r7-004-dump-hab.json
import { readFileSync } from "node:fs";
const { pinPenalty } = await import(new URL("../dist/listingRadius.js", import.meta.url));
const { results } = JSON.parse(readFileSync(process.argv[2], "utf8"));
const evalWith = (term) => {
  let t1 = 0, t3 = 0, t5 = 0, mrr = 0;
  for (const r of results) {
    const jit = r.pinKind === "jittered";
    const tier = r.snapped ? "none" : r.pin === "exact" ? "exact" : "coarse";
    const cs = r.candidates.map((c, i) => ({ ...c, i, s: !jit || c.d === undefined ? c.score : c.score - (pinPenalty(c.d, r.snapped, tier) || 0) + term(c.d) }));
    cs.sort((a, b) => b.s - a.s || a.i - b.i);
    const k = cs.findIndex((c) => c.hit);
    if (k >= 0) { mrr += 1 / (k + 1); if (k < 1) t1++; if (k < 3) t3++; if (k < 5) t5++; }
  }
  return `${t1}/${t3}/${t5} ${(mrr / results.length).toFixed(4)}`;
};
const ss = (d, from, to) => { const t = Math.min(1, Math.max(0, (d - from) / (to - from))); return t * t * (3 - 2 * t); };
console.log("as is (snapped-aware)", evalWith((d) => 0 + 0) , "| note: 'as is' drops the penalty; current =", evalWith((d) => -25 * ss(d, 105, 185)));
const rows = [];
for (const P of [15, 25, 40, 60]) for (const [a, b] of [[30, 120], [40, 140], [50, 150], [60, 130], [60, 160], [80, 160]]) for (const N of [0, 10, 20, 40]) for (const n0 of [12, 20])
  rows.push([`far P${P} ${a}-${b} | near N${N} <${n0}m`, evalWith((d) => -P * ss(d, a, b) - N * (1 - ss(d, n0 * 0.5, n0 * 1.4)))]);
rows.sort((x, y) => +y[1].split(" ")[1] - +x[1].split(" ")[1]);
for (const r of rows.slice(0, 14)) console.log(r[0].padEnd(36), r[1]);
console.log("...worst", rows.at(-1).join("  "));
const agg = {}; for (const [k, v] of rows) { const key = k.split(" | ")[1]; (agg[key] ??= []).push(+v.split("/")[1]); }
console.log("mean top3 by near term:", Object.entries(agg).map(([k, v]) => `${k}: ${(v.reduce((a, b) => a + b) / v.length).toFixed(1)}`).join(" ; "));
const agg2 = {}; for (const [k, v] of rows) { const key = k.split(" | ")[0]; (agg2[key] ??= []).push(+v.split("/")[1]); }
console.log("mean top3 by far term:", Object.entries(agg2).map(([k, v]) => `${k}: ${(v.reduce((a, b) => a + b) / v.length).toFixed(1)}`).join(" ; "));
