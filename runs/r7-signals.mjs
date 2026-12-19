// Which reasons tell the true building from the ones ranked around it? node runs/r7-signals.mjs <dump.json>
// For each reason pattern: share of true buildings carrying it vs share of the wrong candidates in the top 8, and the ratio.
import { readFileSync } from "node:fs";
const { results } = JSON.parse(readFileSync(process.argv[2], "utf8"));
const norm = (w) => w.replace(/\d+([.,]\d+)?/g, "N").replace(/\(.*$/, "").replace(/floor \S+( planta)?( exterior| interior)?/g, "floor F").replace(/from .*$/, "from X").replace(/fits .*$/, "fits X").replace(/ [A-Z]{1,2} side.*$/, " side").replace(/façade \S+/, "façade").trim().slice(0, 58);
const T = new Map(), W = new Map(); let nt = 0, nw = 0;
for (const r of results) {
  const t = r.candidates.find((c) => c.hit); if (!t) continue;
  nt++; for (const k of new Set(t.why.map(norm))) T.set(k, (T.get(k) ?? 0) + 1);
  for (const c of r.candidates.filter((c) => !c.hit).slice(0, 8)) { nw++; for (const k of new Set(c.why.map(norm))) W.set(k, (W.get(k) ?? 0) + 1); }
}
const rows = [...new Set([...T.keys(), ...W.keys()])].map((k) => { const a = (T.get(k) ?? 0), b = (W.get(k) ?? 0); return { k, a, b, lr: ((a + 0.5) / (nt + 1)) / ((b + 0.5) / (nw + 1)) }; }).filter((r) => r.a + r.b >= 12);
rows.sort((x, y) => y.lr - x.lr);
console.log(`true buildings ${nt}, wrong top-8 candidates ${nw}`);
for (const r of rows) console.log(`${r.lr.toFixed(2).padStart(6)}  ln=${Math.log(r.lr).toFixed(2).padStart(5)}  T ${String(r.a).padStart(3)}  W ${String(r.b).padStart(4)}  ${r.k}`);
