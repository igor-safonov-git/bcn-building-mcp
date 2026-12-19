// Offline what-if on a dump (R7_TOP=60 run): replace the pin-distance penalty by another curve and re-rank. No network.
//   node runs/r7-sim.mjs runs/r7-000-dump-idea.json
import { readFileSync } from "node:fs";
const { pinPenalty } = await import(new URL("../dist/listingRadius.js", import.meta.url));
const file = process.argv[2];
const { results } = JSON.parse(readFileSync(file, "utf8"));
const hasStreet = !/pisos/.test(file);
const evalWith = (term) => {
  let t1 = 0, t3 = 0, t5 = 0, mrr = 0;
  for (const r of results) {
    const tier = r.snapped ? "none" : hasStreet && r.pin === "exact" ? "exact" : "coarse";
    const cs = r.candidates.map((c, i) => ({ ...c, i, s: c.score - (pinPenalty(c.d, r.snapped, tier) || 0) + (c.d === undefined || r.snapped ? 0 : term(c.d)) }));
    cs.sort((a, b) => b.s - a.s || a.i - b.i);
    const k = cs.findIndex((c) => c.hit);
    if (k >= 0) { mrr += 1 / (k + 1); if (k < 1) t1++; if (k < 3) t3++; if (k < 5) t5++; }
  }
  return `${t1}/${t3}/${t5} mrr ${(mrr / results.length).toFixed(4)}`;
};
const smooth = (d, from, to, P) => { const t = Math.min(1, Math.max(0, (d - from) / (to - from))); return -P * t * t * (3 - 2 * t); };
console.log(file, "n", results.length, "snapped", results.filter((r) => r.snapped).length, "pin kinds", JSON.stringify(results.reduce((a, r) => ((a[r.pin] = (a[r.pin] ?? 0) + 1), a), {})));
console.log("current        ", evalWith((d) => smooth(d, hasStreet ? 105 : 115, hasStreet ? 185 : 195, 25)));
console.log("none           ", evalWith(() => 0));
for (const P of [20, 40, 60, 90, 130]) for (const sig of [10, 20, 35, 50, 70]) console.log(`gauss P${P} s${sig}`.padEnd(16), evalWith((d) => P * Math.exp(-(d * d) / (2 * sig * sig))));
for (const P of [25, 40, 60, 90]) for (const [a, b] of [[0, 60], [10, 80], [20, 100], [30, 120], [40, 140], [50, 150], [60, 130], [70, 160]]) console.log(`ramp P${P} ${a}-${b}`.padEnd(16), evalWith((d) => smooth(d, a, b, P)));
