// Split benchmark cases into train (70 %) and holdout (30 %), deterministically and stratified by category.
//
//   node dist/scripts/split.js fixtures/benchmark.real.json
//   -> fixtures/benchmark.train.json, fixtures/benchmark.holdout.json
//
// Within a category the cases are ordered by a hash of the listing id and the first 30 % are held out. Cases whose truth is the
// same parcel stay on the same side, so a building seen in training is never a holdout answer.
import { readFileSync, writeFileSync } from "node:fs";
import { hash01, type BenchCase } from "./benchmark.js";

export const HOLDOUT_SHARE = 0.3;

export function splitCases(cases: BenchCase[], share = HOLDOUT_SHARE): { train: BenchCase[]; holdout: BenchCase[] } {
  // one group per parcel, filed under the category of its first case by hash
  const groups = new Map<string, BenchCase[]>();
  const byHash = [...cases].sort((a, b) => hash01(a.id, "split") - hash01(b.id, "split") || a.id.localeCompare(b.id));
  for (const c of byHash) {
    const k = c.truth.parcelRef ?? c.id;
    groups.set(k, [...(groups.get(k) ?? []), c]);
  }
  const strata = new Map<string, BenchCase[][]>();
  for (const g of groups.values()) {
    const k = g[0].category ?? "uncategorised";
    strata.set(k, [...(strata.get(k) ?? []), g]);
  }
  // the fraction a category could not take (a 2-case category has no 30 %) is carried to the next one, so the total stays 30 %
  const held = new Set<BenchCase>();
  let carry = 0;
  for (const [, list] of [...strata].sort(([a], [b]) => a.localeCompare(b))) {
    const want = list.reduce((a, g) => a + g.length, 0) * share + carry;
    let n = 0;
    for (const g of list) {
      if (n + g.length / 2 > want) break;
      g.forEach((c) => held.add(c));
      n += g.length;
    }
    carry = want - n;
  }
  const sorted = [...cases].sort((a, b) => a.id.localeCompare(b.id));
  return { train: sorted.filter((c) => !held.has(c)), holdout: sorted.filter((c) => held.has(c)) };
}

function main() {
  const file = process.argv[2] ?? "fixtures/benchmark.real.json";
  const { cases } = JSON.parse(readFileSync(file, "utf8")) as { cases: BenchCase[] };
  const parts = splitCases(cases);
  for (const [name, list] of Object.entries(parts)) {
    const out = file.replace(/\.real\.json$|\.json$/, `.${name}.json`);
    writeFileSync(out, JSON.stringify({ description: `${name} part of ${file} (split.js: stratified by category, ordered by id hash, 30 % held out)`, cases: list }, null, 2) + "\n");
    const counts: Record<string, number> = {};
    for (const c of list) counts[c.category ?? "uncategorised"] = (counts[c.category ?? "uncategorised"] ?? 0) + 1;
    console.log(`${name}: ${list.length} cases -> ${out}`, counts);
  }
}

if (process.argv[1]?.endsWith("split.js")) main();
