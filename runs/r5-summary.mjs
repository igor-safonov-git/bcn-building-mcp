import { readFileSync } from "node:fs";
const L = (f) => JSON.parse(readFileSync(`runs/${f}.json`));
let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
for (const [name, a, b] of [["hab train", "r5-000-base-hab", "r5-007d-ground-hab"], ["pisos train", "r5-000-base-pisos", "r5-007d-ground-pisos"], ["hab holdout", "r5-holdout-base-hab", "r5-holdout-final-hab"], ["pisos holdout", "r5-holdout-base-pisos", "r5-holdout-final-pisos"]]) {
  const A = L(a), B = L(b), old = new Map(A.results.map((r) => [r.id, r]));
  const rr = (r) => (r.rank ? 1 / r.rank : 0);
  const d = B.results.map((r) => rr(r) - rr(old.get(r.id)));
  const boot = Array.from({ length: 20000 }, () => d.reduce((s) => s + d[Math.floor(rnd() * d.length)], 0) / d.length).sort((x, y) => x - y);
  const row = (s) => `${s.top1} / ${s.top3} / ${s.top5} / ${s.top10} MRR ${s.mrr} wh ${s.wrongHighRank1}|${s.wrongHighAnyRank} high ${s.high} examined ${s.examined}/${s.cases} reachMRR ${s.mrrAmongReached}`;
  console.log(`## ${name}\n base  ${row(A.summary)}\n final ${row(B.summary)}\n better ${d.filter((x) => x > 0).length} worse ${d.filter((x) => x < 0).length}; dMRR ${(B.summary.mrr - A.summary.mrr).toFixed(4)} 95% [${boot[500].toFixed(3)}, ${boot[19500].toFixed(3)}]`);
  for (const [c, v] of Object.entries(B.summary.byCategory)) console.log(`   ${c} n=${v.n} top1 ${A.summary.byCategory[c].top1}->${v.top1} top3 ${A.summary.byCategory[c].top3}->${v.top3}`);
}
