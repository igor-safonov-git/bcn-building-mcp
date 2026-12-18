// Fit the likelihood ratios of bayes.ts to benchmark results, offline.
//
//   node dist/scripts/benchmark.js fixtures/benchmark.real.json --dump bench.dump.json     (network: once)
//   node dist/scripts/fit-lr.js bench.dump.json [more.dump.json] [--out lr.fitted.json] [--folds 5] [--min-hits 5] [--no-climb] [--fix dist]
//
// Two steps, both deterministic:
//  1. counts — for every signal, how often the TRUE building shows it vs. the other candidates of the same search
//     (Laplace-smoothed). Keys seen on fewer than --min-hits true buildings keep their expert default.
//  2. hill climb — coordinate ascent over the table: each ratio is nudged up or down while that improves how the true
//     building ranks (mean reciprocal rank, ties broken by its softmax share), with a small pull towards the defaults.
// It reports the ranking quality before and after, and a k-fold cross-validated figure: with few cases the in-sample gain is
// mostly over-fitting, and the cross-validated one says so. Use the result with LR_TABLE_FILE=lr.fitted.json RANK_BY=logodds
// (Node / CLI / benchmark) or the LR_TABLE_JSON + RANK_BY variables of the Worker.
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { LR_DEFAULTS, type LrKey } from "../bayes.js";
import type { DumpCase } from "./benchmark.js";

export type LrTable = Record<LrKey, number>;
export const LR_MIN = 0.02;
export const LR_MAX = 200;
/** Keys the fitter may change: the ones candidates' signals trigger (everything else — rarity, POI, shop… — arrives as `extra`). */
export const TUNABLE = (Object.keys(LR_DEFAULTS) as LrKey[]).filter((k) => /^(kwh|co2|letter|area|floor|year|heating|recency|reason|unitM2|dist|cadFloor|cadM2)/.test(k));

const logOddsOf = (keys: LrKey[], extra: number, t: LrTable) => keys.reduce((a, k) => a + Math.log(t[k] ?? 1), extra);

export interface Quality { cases: number; found: number; top1: number; top3: number; mrr: number; meanLogShare: number }

/** Rank the dumped candidates of every case under a table. Truth absent from a case = rank ∞ (it cannot be fitted). Pure. */
export function evaluate(cases: DumpCase[], t: LrTable): Quality {
  let found = 0, top1 = 0, top3 = 0, rr = 0, logShare = 0;
  for (const c of cases) {
    const i = c.candidates.findIndex((x) => x.hit);
    if (i < 0) continue;
    found++;
    const lo = c.candidates.map((x) => logOddsOf(x.keys, x.extra, t));
    // rank = 1 + candidates strictly ahead (a tie is broken by the original order, as the finder does)
    const rank = 1 + lo.filter((v, j) => v > lo[i] || (v === lo[i] && j < i)).length;
    if (rank === 1) top1++;
    if (rank <= 3) top3++;
    rr += 1 / rank;
    const m = Math.max(...lo);
    logShare += lo[i] - m - Math.log(lo.reduce((a, v) => a + Math.exp(v - m), 0));
  }
  return { cases: cases.length, found, top1, top3, mrr: cases.length ? rr / cases.length : 0, meanLogShare: found ? logShare / found : 0 };
}

/** Step 1: P(signal | true building) / P(signal | another candidate), Laplace-smoothed; rare keys keep the default. Pure. */
export function fitCounts(cases: DumpCase[], minHits = 5): { table: LrTable; counts: Record<string, { hits: number; others: number }> } {
  const usable = cases.filter((c) => c.candidates.some((x) => x.hit));
  const hitN = usable.length;
  const otherN = usable.reduce((a, c) => a + c.candidates.filter((x) => !x.hit).length, 0);
  const counts: Record<string, { hits: number; others: number }> = {};
  for (const c of usable)
    for (const x of c.candidates)
      for (const k of new Set(x.keys)) {
        counts[k] ??= { hits: 0, others: 0 };
        if (x.hit) counts[k].hits++; else counts[k].others++;
      }
  const table: LrTable = { ...LR_DEFAULTS };
  if (!hitN || !otherN) return { table, counts };
  for (const k of TUNABLE) {
    const n = counts[k];
    if (!n || n.hits + n.others === 0 || n.hits < minHits) continue; // too rare among true buildings to estimate
    const lr = ((n.hits + 1) / (hitN + 2)) / ((n.others + 1) / (otherN + 2));
    table[k] = Math.min(LR_MAX, Math.max(LR_MIN, Math.round(lr * 100) / 100));
  }
  return { table, counts };
}

/** What the climb maximises: reciprocal rank first, the truth's softmax share as a tie-break, minus a pull towards the defaults. */
export function objective(cases: DumpCase[], t: LrTable, ridge = 0.002): number {
  const q = evaluate(cases, t);
  const drift = TUNABLE.reduce((a, k) => a + Math.log(t[k] / LR_DEFAULTS[k]) ** 2, 0);
  return q.mrr + 0.02 * q.meanLogShare - ridge * drift;
}

/** Step 2: coordinate ascent. Deterministic (fixed key order and step sizes); stops when a full sweep changes nothing. Pure. */
export function hillClimb(cases: DumpCase[], start: LrTable, opts: { maxSweeps?: number; ridge?: number; keys?: LrKey[] } = {}): { table: LrTable; sweeps: number; moves: number } {
  const t: LrTable = { ...start };
  const keys = (opts.keys ?? TUNABLE).filter((k) => cases.some((c) => c.candidates.some((x) => x.keys.includes(k))));
  let best = objective(cases, t, opts.ridge);
  let moves = 0, sweeps = 0;
  for (; sweeps < (opts.maxSweeps ?? 40); sweeps++) {
    let improved = false;
    for (const k of keys)
      for (const step of [2, 0.5, 1.3, 1 / 1.3, 1.1, 1 / 1.1]) {
        const old = t[k];
        const next = Math.min(LR_MAX, Math.max(LR_MIN, old * step));
        if (next === old) continue;
        t[k] = next;
        const score = objective(cases, t, opts.ridge);
        if (score > best + 1e-9) { best = score; moves++; improved = true; } else t[k] = old;
      }
    if (!improved) break;
  }
  for (const k of keys) t[k] = Math.round(t[k] * 100) / 100;
  return { table: t, sweeps, moves };
}

/** k-fold: fit on k−1 folds, evaluate on the held-out one; the folds are fixed by case order. Pure. */
export function crossValidate(cases: DumpCase[], folds: number, fit: (train: DumpCase[]) => LrTable): Quality {
  const k = Math.max(2, Math.min(folds, cases.length));
  let acc: Quality = { cases: 0, found: 0, top1: 0, top3: 0, mrr: 0, meanLogShare: 0 };
  for (let f = 0; f < k; f++) {
    const test = cases.filter((_, i) => i % k === f);
    if (!test.length) continue;
    const q = evaluate(test, fit(cases.filter((_, i) => i % k !== f)));
    acc = { cases: acc.cases + q.cases, found: acc.found + q.found, top1: acc.top1 + q.top1, top3: acc.top3 + q.top3, mrr: acc.mrr + q.mrr * q.cases, meanLogShare: acc.meanLogShare + q.meanLogShare * q.found };
  }
  return { ...acc, mrr: acc.cases ? acc.mrr / acc.cases : 0, meanLogShare: acc.found ? acc.meanLogShare / acc.found : 0 };
}

const line = (name: string, q: Quality) => `${name.padEnd(28)} top-1 ${q.top1}/${q.cases}   top-3 ${q.top3}/${q.cases}   MRR ${q.mrr.toFixed(3)}   (truth among the candidates in ${q.found}/${q.cases})`;

async function main() {
  const { values: v, positionals } = parseArgs({ allowPositionals: true, options: { out: { type: "string", default: "lr.fitted.json" }, folds: { type: "string", default: "5" }, "min-hits": { type: "string", default: "5" }, fix: { type: "string" }, "no-climb": { type: "boolean", default: false } } });
  if (!positionals.length) throw new Error("usage: fit-lr.js <bench.dump.json> [more…] [--out lr.fitted.json]");
  const cases = positionals.flatMap((f) => (JSON.parse(readFileSync(f, "utf8")) as { cases: DumpCase[] }).cases);
  const minHits = Number(v["min-hits"]);
  // --fix dist,rarity: keys starting like this keep their defaults (e.g. distance when the benchmark's pins are synthetic)
  const fixed = v.fix?.split(",").filter(Boolean) ?? [];
  const keys = TUNABLE.filter((k) => !fixed.some((p) => k.startsWith(p)));
  const fit = (train: DumpCase[]) => {
    const counted = fitCounts(train, minHits).table;
    for (const k of TUNABLE) if (!keys.includes(k)) counted[k] = LR_DEFAULTS[k];
    return v["no-climb"] ? counted : hillClimb(train, counted, { keys }).table;
  };
  const before = evaluate(cases, { ...LR_DEFAULTS });
  const { counts } = fitCounts(cases, minHits);
  const table = fit(cases);
  const after = evaluate(cases, table);
  const cv = crossValidate(cases, Number(v.folds), fit);
  console.log(line("expert defaults", before));
  console.log(line("fitted (in-sample)", after));
  console.log(line(`fitted (${v.folds}-fold held-out)`, cv));
  const changed = TUNABLE.filter((k) => table[k] !== LR_DEFAULTS[k]);
  for (const k of changed) console.log(`  ${k.padEnd(14)} ${String(LR_DEFAULTS[k]).padStart(6)} -> ${String(table[k]).padStart(6)}   (true buildings ${counts[k]?.hits ?? 0}, others ${counts[k]?.others ?? 0})`);
  if (before.found < 30) console.log(`WARNING: only ${before.found} cases have the true building among the candidates — too few to trust a fit; collect more listings.`);
  if (cv.mrr < before.mrr) console.log("WARNING: the held-out result is worse than the defaults: the fit is over-fitting, do not deploy it.");
  // How often the true building was not among the candidates at all: the measured prior of "none of these".
  const outOfScope = before.found >= 30 ? Math.round(((cases.length - before.found + 1) / (cases.length + 2)) * 1000) / 1000 : undefined;
  if (outOfScope !== undefined) console.log(`  priorOutOfScope ${String(LR_DEFAULTS.priorOutOfScope).padStart(6)} -> ${String(outOfScope).padStart(6)}   (true building missing from the candidates in ${cases.length - before.found} of ${cases.length} cases)`);
  writeFileSync(v.out!, JSON.stringify({ fittedOn: { cases: cases.length, found: before.found }, before, after, heldOut: cv, lr: { ...Object.fromEntries(changed.map((k) => [k, table[k]])), ...(outOfScope !== undefined ? { priorOutOfScope: outOfScope } : {}) } }, null, 2));
  console.log(`wrote ${changed.length} fitted ratios to ${v.out}`);
}

if (process.argv[1]?.endsWith("fit-lr.js")) main().catch((e) => { console.error(e); process.exit(1); });
