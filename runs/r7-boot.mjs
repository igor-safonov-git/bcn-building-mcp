// Paired bootstrap of the top-3 and MRR change between two runs: node runs/r7-boot.mjs base.json final.json
import { readFileSync } from "node:fs";
const [a, b] = process.argv.slice(2).map((f) => JSON.parse(readFileSync(f, "utf8")).results);
const B = new Map(b.map((r) => [r.id, r]));
const pairs = a.filter((r) => B.has(r.id)).map((r) => [r, B.get(r.id)]);
const t3 = (r) => (r.rank && r.rank <= 3 ? 1 : 0), rr = (r) => (r.rank && r.rank <= 10 ? 1 / r.rank : 0);
let seed = 12345; const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
const N = pairs.length, d3 = [], dm = [], f3 = [];
for (let i = 0; i < 10000; i++) { let x = 0, y = 0, z = 0; for (let k = 0; k < N; k++) { const [p, q] = pairs[Math.floor(rnd() * N)]; x += t3(q) - t3(p); y += rr(q) - rr(p); z += t3(q); } d3.push(x / N); dm.push(y / N); f3.push(z / N); }
const q = (v, p) => v.slice().sort((m, n) => m - n)[Math.floor(p * (v.length - 1))];
const s = (f, rs) => rs.reduce((m, r) => m + f(r), 0);
console.log(`n=${N} top-3 ${s(t3, a)} -> ${s(t3, b)} (${(100 * s(t3, b) / N).toFixed(1)} %, 95 % interval ${(100 * q(f3, 0.025)).toFixed(1)}-${(100 * q(f3, 0.975)).toFixed(1)} %); change ${(100 * (s(t3, b) - s(t3, a)) / N).toFixed(1)} points, 95 % interval ${(100 * q(d3, 0.025)).toFixed(1)} to ${(100 * q(d3, 0.975)).toFixed(1)}; MRR change ${((s(rr, b) - s(rr, a)) / N).toFixed(4)}, interval ${q(dm, 0.025).toFixed(4)} to ${q(dm, 0.975).toFixed(4)}; better ${pairs.filter(([p, q]) => (q.rank ?? 99) < (p.rank ?? 99)).length}, worse ${pairs.filter(([p, q]) => (q.rank ?? 99) > (p.rank ?? 99)).length}`);
