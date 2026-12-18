// node runs/r5-cmp.mjs a.json b.json : which cases changed rank between two r5-bench outputs.
import { readFileSync } from "node:fs";
const [a, b] = process.argv.slice(2).map((f) => JSON.parse(readFileSync(f, "utf8")));
const old = new Map(a.results.map((r) => [r.id, r]));
let up = 0, down = 0;
const lines = [];
for (const r of b.results) {
  const o = old.get(r.id);
  if (o.rank === r.rank) continue;
  const better = (r.rank ?? 99) < (o.rank ?? 99);
  better ? up++ : down++;
  lines.push(`  ${better ? "+" : "-"} ${r.id} ${r.category} ${o.rank ?? "miss"} -> ${r.rank ?? "miss"}`);
}
console.log(`MRR ${a.summary.mrr} -> ${b.summary.mrr}, top1 ${a.summary.top1}->${b.summary.top1}, top3 ${a.summary.top3}->${b.summary.top3}, top5 ${a.summary.top5}->${b.summary.top5}; ${up} better, ${down} worse`);
console.log(lines.join("\n"));
// refused lookups must be the same in both runs, or the comparison is confounded
const missA = new Set(a.missedUrls), missB = new Set(b.missedUrls);
const only = [...missB].filter((u) => !missA.has(u)), gone = [...missA].filter((u) => !missB.has(u));
console.log(`wrong high @1 ${b.summary.wrongHighRank1}, any rank ${a.summary.wrongHighAnyRank} -> ${b.summary.wrongHighAnyRank}; high ${a.summary.high} -> ${b.summary.high}; refused ${missA.size} -> ${missB.size} (new ${only.length}, gone ${gone.length})`);
for (const u of only.slice(0, 5)) console.log("  NEW MISS " + decodeURIComponent(u).slice(0, 180));
