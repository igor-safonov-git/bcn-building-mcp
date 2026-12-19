// Listwise fit of additive corrections per reason pattern on a dump, with k-fold cross-validation. Offline.
//   node runs/r7-fit.mjs <dump.json> [l2]
import { readFileSync } from "node:fs";
const { results } = JSON.parse(readFileSync(process.argv[2], "utf8"));
const L2 = Number(process.argv[3] ?? 0.05);
const norm = (w) => w.replace(/\d+([.,]\d+)?/g, "N").replace(/\(.*$/, "").replace(/floor \S+( planta)?( exterior| interior)?/g, "floor F").replace(/from .*$/, "from X").replace(/fits .*$/, "fits X").replace(/ [A-Z]{1,2} side.*$/, " side").replace(/façade \S+/, "façade").trim().slice(0, 58);
const SKIP = /open views|bright claim|open side|walking distance|no open|m from X|elevator|obstruction|sun|farther/; // enrichment of the top few only, or pin terms
const cases = results.filter((r) => r.candidates.some((c) => c.hit)).map((r) => ({ id: r.id, cands: r.candidates.slice(0, 40).map((c) => ({ hit: c.hit, score: c.score, keys: [...new Set(c.why.map(norm))].filter((k) => !SKIP.test(k)) })) }));
const count = new Map(); for (const c of cases) for (const x of c.cands) for (const k of x.keys) count.set(k, (count.get(k) ?? 0) + 1);
const feats = [...count].filter(([, n]) => n >= 25).map(([k]) => k);
const fi = new Map(feats.map((k, i) => [k, i]));
for (const c of cases) for (const x of c.cands) x.x = x.keys.map((k) => fi.get(k)).filter((i) => i !== undefined);
const sOf = (x, w) => x.score + x.x.reduce((a, i) => a + w[i], 0);
const train = (set) => {
  const w = new Float64Array(feats.length);
  for (let it = 0; it < 600; it++) {
    const g = new Float64Array(feats.length);
    for (const c of set) {
      const s = c.cands.map((x) => sOf(x, w) / 10); const mx = Math.max(...s); const e = s.map((v) => Math.exp(v - mx)); const Z = e.reduce((a, b) => a + b);
      c.cands.forEach((x, j) => { const p = e[j] / Z; const d = (x.hit ? 1 : 0) - p; for (const i of x.x) g[i] += d / 10; });
    }
    for (let i = 0; i < w.length; i++) w[i] += 6 * (g[i] / set.length * 10 - L2 * w[i] / 10);
  }
  return w;
};
const evalSet = (set, w) => { let t1 = 0, t3 = 0, m = 0; for (const c of set) { const cs = c.cands.map((x, i) => ({ hit: x.hit, i, s: sOf(x, w) })).sort((a, b) => b.s - a.s || a.i - b.i); const k = cs.findIndex((x) => x.hit); m += 1 / (k + 1); if (k < 1) t1++; if (k < 3) t3++; } return { t1, t3, m }; };
const zero = new Float64Array(feats.length);
const b = evalSet(cases, zero); console.log(`cases ${cases.length}, features ${feats.length}, L2 ${L2}`); console.log(`base        top1 ${b.t1} top3 ${b.t3} mrr ${(b.m / cases.length).toFixed(4)}`);
const wAll = train(cases); const a = evalSet(cases, wAll); console.log(`fit on all  top1 ${a.t1} top3 ${a.t3} mrr ${(a.m / cases.length).toFixed(4)}  (in-sample)`);
const K = 8; let cv = { t1: 0, t3: 0, m: 0 };
for (let k = 0; k < K; k++) { const te = cases.filter((_, i) => i % K === k), tr = cases.filter((_, i) => i % K !== k); const r = evalSet(te, train(tr)); cv.t1 += r.t1; cv.t3 += r.t3; cv.m += r.m; }
console.log(`${K}-fold CV   top1 ${cv.t1} top3 ${cv.t3} mrr ${(cv.m / cases.length).toFixed(4)}  (out-of-sample)`);
console.log([...feats.keys()].sort((x, y) => Math.abs(wAll[y]) - Math.abs(wAll[x])).slice(0, 16).map((i) => `${wAll[i] >= 0 ? "+" : ""}${wAll[i].toFixed(1).padStart(5)}  n=${String(count.get(feats[i])).padStart(4)}  ${feats[i]}`).join("\n"));
