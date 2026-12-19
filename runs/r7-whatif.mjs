// Offline what-if on dumps (R7_TOP=60): add a delta to every candidate carrying a reason that matches a pattern, re-rank.
//   node runs/r7-whatif.mjs <label>   reads runs/r7-<label>-dump-{hab,idea,pisos}.json
import { readFileSync } from "node:fs";
const label = process.argv[2];
const sets = Object.fromEntries(["hab", "idea", "pisos"].map((s) => [s, JSON.parse(readFileSync(`runs/r7-${label}-dump-${s}.json`, "utf8")).results]));
const run = (results, fn) => { let t1 = 0, t3 = 0, m = 0; for (const r of results) { const cs = r.candidates.map((c, i) => ({ c, i, s: c.score + fn(c, r) })); cs.sort((a, b) => b.s - a.s || a.i - b.i); const k = cs.findIndex((x) => x.c.hit); if (k >= 0 && k < 10) { m += 1 / (k + 1); if (k < 1) t1++; if (k < 3) t3++; } } return { t1, t3, m: m / results.length }; };
const has = (c, re) => c.why.some((w) => re.test(w));
const base = Object.fromEntries(Object.entries(sets).map(([s, r]) => [s, run(r, () => 0)]));
const show = (name, fn) => console.log(name.padEnd(58), Object.entries(sets).map(([s, r]) => { const x = run(r, fn); const d3 = x.t3 - base[s].t3; return `${s} ${x.t1}/${x.t3}${d3 ? (d3 > 0 ? "(+" + d3 + ")" : "(" + d3 + ")") : ""} ${(x.m - base[s].m >= 0 ? "+" : "") + (x.m - base[s].m).toFixed(4)}`; }).join("   "));
show("base", () => 0);
const T = [
  ["no home on ground floor", /no home on the ground floor/, [5, 10]],
  ["cert area 'vs' built (mismatch)", /^area [\d.]+ m² vs/, [3, 6, 10]],
  ["cert usable area 'vs' (mismatch)", /^usable area [\d.]+ m² vs/, [3, 6, 10]],
  ["undivided", /one undivided|two undivided/, [-10, -5, 5, 10]],
  ["flat with the listed m² (±1)", /has the listed [\d.]+ m² built/, [-5, 5, 10]],
  ["N of N flats fit", /flats on floor .* fit /, [-5, 5]],
  ["flats close to", /are close to [\d.]+ m² built/, [-4, 4]],
  ["exact year + floor + size", /all match in the Cadastre/, [-8, 8, 15]],
  ["Cadastre year exact", /^Cadastre year \d+$/, [-5, 5, 10]],
  ["certified unit m² in Cadastre", /the certified unit is/, [-5, 5]],
  ["floor exists", /Cadastre: floor .* exists/, [-5, 5]],
  ["cert floor (±1 low-floor naming)", /low-floor naming/, [-5, 5]],
  ["certificate issued for sale", /certificate issued for/, [3, 6]],
  ["certificate registered recently", /certificate registered/, [4, 8]],
  ["kWh ±2%", /^kWh\/m² ±2%/, [-10, 10, 20]],
  ["CO2 ±2%", /^CO₂ ±2%/, [-10, 10, 20]],
  ["letter match", /^letter [A-G]$/, [-5, 5, 10]],
  ["names this street", /names this street/, [-20, -40]],
  ["entrance on listed street", /entrance on the listed street/, [5, 10, 20]],
  ["area fits (cert)", /^area [\d.]+ m² fits/, [-5, 5]],
  ["area only roughly fits", /only roughly fits/, [-5, 5]],
  ["elevator unlikely (≤3 floors)", /elevator is unlikely/, [-5, 5]],
  ["other flats' certificates rule", /are for other flats/, [-8, 8]],
];
for (const [name, re, ds] of T) for (const d of ds) show(`${name} ${d > 0 ? "+" : ""}${d}`, (c) => (has(c, re) ? d : 0));
show("no entrance on the listed street (examined, street known) -10", (c, r) => (c.ex && r.candidates.some((x) => has(x, /entrance on the listed street/)) && !has(c, /entrance on the listed street/) ? -10 : 0));
show("no entrance on the listed street (examined, street known) -20", (c, r) => (c.ex && r.candidates.some((x) => has(x, /entrance on the listed street/)) && !has(c, /entrance on the listed street/) ? -20 : 0));
