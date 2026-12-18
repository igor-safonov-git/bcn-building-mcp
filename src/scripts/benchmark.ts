// Benchmark harness: how often is the listing's true building ranked first / in the top 5?
//
//   npm run build
//   node dist/scripts/benchmark.js [fixtures.json] [--top 10] [--no-enrich] [--json]      run (live Socrata / Cadastre, ≈ 45 requests per case)
//   node dist/scripts/benchmark.js --generate 8 --out fixtures/benchmark.sample.json       sample real ICAEN certificates -> 3 cases each
//
// A case = listing facts WITHOUT the house number + the truth (parcel ref and/or house number). Reports top-1 / top-5 accuracy, MRR,
// and calibration of `probability` (Brier score and log-loss of "the top candidate is right"), overall and per confidence level.
// Fixtures generated from the register are a sanity check, not an independent ground truth: replace/extend them with listings whose
// address you verified (same JSON shape).
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { findListing, ListingFacts, CandidateBuilding, normNumber } from "../findListing.js";
import { brier, logLoss } from "../bayes.js";
import { initNodeData } from "../nodeData.js";

export interface BenchCase {
  id: string;
  note?: string;
  facts: ListingFacts;
  truth: { parcelRef?: string; number?: string };
}

export interface CaseResult { id: string; rank?: number; confidence?: string; probability?: number; error?: string }
export interface BenchReport {
  cases: number;
  evaluated: number;
  top1: number;
  top5: number;
  top1Rate: number;
  top5Rate: number;
  mrr: number;
  brier: number;
  logLoss: number;
  byConfidence: Record<string, { n: number; top1: number }>;
  results: CaseResult[];
}

export type Finder = (facts: ListingFacts, top: number) => Promise<{ candidates: CandidateBuilding[] }>;

/** Is `c` the truth? Parcel ref (14 chars) when both known, else house number. Pure. */
export function isHit(c: CandidateBuilding, truth: BenchCase["truth"]): boolean {
  if (truth.parcelRef && c.parcelRef) return c.parcelRef.slice(0, 14).toUpperCase() === truth.parcelRef.slice(0, 14).toUpperCase();
  if (truth.number) return normNumber(c.number) === normNumber(truth.number);
  return false;
}

/** 1-based rank of the truth among the candidates, or undefined. Pure. */
export const rankOf = (cands: CandidateBuilding[], truth: BenchCase["truth"]) => {
  const i = cands.findIndex((c) => isHit(c, truth));
  return i < 0 ? undefined : i + 1;
};

export async function runBenchmark(cases: BenchCase[], find: Finder, top = 10): Promise<BenchReport> {
  const results: CaseResult[] = [];
  for (const c of cases) {
    try {
      const r = await find(c.facts, top);
      const first = r.candidates[0];
      results.push({ id: c.id, rank: rankOf(r.candidates, c.truth), confidence: first?.confidence, probability: first?.probability });
    } catch (e) {
      results.push({ id: c.id, error: (e as Error).message });
    }
  }
  const ok = results.filter((r) => !r.error);
  const top1 = ok.filter((r) => r.rank === 1).length;
  const top5 = ok.filter((r) => r.rank !== undefined && r.rank <= 5).length;
  const preds = ok.filter((r) => r.probability !== undefined).map((r) => ({ p: r.probability!, hit: r.rank === 1 }));
  const byConfidence: BenchReport["byConfidence"] = {};
  for (const r of ok) {
    const k = r.confidence ?? "none";
    byConfidence[k] ??= { n: 0, top1: 0 };
    byConfidence[k].n++;
    if (r.rank === 1) byConfidence[k].top1++;
  }
  return {
    cases: cases.length,
    evaluated: ok.length,
    top1,
    top5,
    top1Rate: ok.length ? top1 / ok.length : NaN,
    top5Rate: ok.length ? top5 / ok.length : NaN,
    mrr: ok.length ? ok.reduce((a, r) => a + (r.rank ? 1 / r.rank : 0), 0) / ok.length : NaN,
    brier: brier(preds),
    logLoss: logLoss(preds),
    byConfidence,
    results,
  };
}

export function formatReport(r: BenchReport): string {
  const pct = (x: number) => (Number.isNaN(x) ? "n/a" : `${(x * 100).toFixed(1)}%`);
  const lines = [
    `cases: ${r.cases} (evaluated ${r.evaluated}, errors ${r.cases - r.evaluated})`,
    `top-1: ${r.top1}/${r.evaluated} = ${pct(r.top1Rate)}    top-5: ${r.top5}/${r.evaluated} = ${pct(r.top5Rate)}    MRR: ${Number.isNaN(r.mrr) ? "n/a" : r.mrr.toFixed(3)}`,
    `calibration of P(top-1 correct): Brier ${Number.isNaN(r.brier) ? "n/a" : r.brier.toFixed(3)}   log-loss ${Number.isNaN(r.logLoss) ? "n/a" : r.logLoss.toFixed(3)}`,
    ...Object.entries(r.byConfidence).map(([k, v]) => `  confidence ${k}: ${v.top1}/${v.n} top-1 correct`),
  ];
  for (const x of r.results) lines.push(`  ${x.error ? "ERR " : x.rank === 1 ? "ok  " : x.rank ? `#${x.rank}  ` : "miss"} ${x.id}${x.error ? `  ${x.error}` : ""}`);
  return lines.join("\n");
}

// ---------- fixture generation from real ICAEN certificates ----------
type Row = Record<string, string>;
const DATASET = "https://analisi.transparenciacatalunya.cat/resource/j6ii-t3w2.json";

/** Three cases per certificate: values (kWh+CO₂+area+floor), no-energy (area/floor/year/letter only, built area jittered), value-only (kWh+CO₂+postcode). Pure. */
export function casesFromCert(r: Row): BenchCase[] {
  const num = (k: string) => Number(r[k]);
  const street = r.adre_a.replace(/\s+/g, " ").trim();
  const base = { street, postalCode: r.codi_postal, municipality: r.poblacio };
  const truth = { parcelRef: r.referencia_cadastral.slice(0, 14), number: r.numero };
  const area = num("metres_cadastre");
  const id = `${street} ${r.numero} ${r.pis}-${r.porta}`;
  return [
    { id: `${id} [values]`, facts: { ...base, usableM2: area, floor: r.pis, yearBuilt: num("any_construccio"), energyLetter: r.qualificaci_de_consum_d, energyKwhM2: num("energia_prim_ria_no_renovable"), co2KgM2: num("emissions_de_co2") }, truth },
    { id: `${id} [no-energy]`, facts: { ...base, areaM2: Math.round(area * 1.12), floor: r.pis, yearBuilt: num("any_construccio"), energyLetter: r.qualificaci_de_consum_d }, truth },
    { id: `${id} [value-only]`, facts: { postalCode: r.codi_postal, municipality: r.poblacio, energyKwhM2: num("energia_prim_ria_no_renovable"), co2KgM2: num("emissions_de_co2") }, truth },
  ];
}

async function generate(n: number, out: string) {
  const where = "upper(poblacio) like 'B_RC_L_N_' AND us_edifici like 'Habitatge%' AND energia_prim_ria_no_renovable > 0 AND emissions_de_co2 > 0"; // numeric columns only: metres_cadastre / any_construccio are text, filtered below
  const p = new URLSearchParams({ $where: where, $limit: "4000", $offset: "60000", $order: "num_cas" });
  if (process.env.SOCRATA_APP_TOKEN) p.set("$$app_token", process.env.SOCRATA_APP_TOKEN);
  const rows = (await (await fetch(`${DATASET}?${p}`)).json()) as Row[];
  const usable = rows.filter((r) => Number(r.any_construccio) > 1800 && Number(r.metres_cadastre) > 20 && r.adre_a && r.numero && r.pis && r.referencia_cadastral?.length >= 14 && r.codi_postal && r.qualificaci_de_consum_d);
  const seen = new Set<string>();
  const picked: Row[] = [];
  const stride = Math.max(1, Math.floor(usable.length / (n * 3)));
  for (let i = 0; i < usable.length && picked.length < n; i += stride) {
    const street = usable[i].adre_a;
    if (seen.has(street)) continue;
    seen.add(street);
    picked.push(usable[i]);
  }
  const cases = picked.flatMap(casesFromCert);
  writeFileSync(out, JSON.stringify({ description: "Sampled from the ICAEN register (num_cas order, offset 60000): house number hidden, truth = the certificate's parcel/number. Not an independent ground truth.", cases }, null, 2));
  console.log(`wrote ${cases.length} cases (${picked.length} certificates) to ${out}`);
}

async function main() {
  const { values: v, positionals } = parseArgs({
    allowPositionals: true,
    options: { top: { type: "string", default: "10" }, "no-enrich": { type: "boolean", default: false }, json: { type: "boolean", default: false }, generate: { type: "string" }, out: { type: "string", default: "fixtures/benchmark.sample.json" } },
  });
  if (v.generate) return generate(Number(v.generate), v.out!);
  initNodeData();
  const file = positionals[0] ?? "fixtures/benchmark.sample.json";
  const parsed = JSON.parse(readFileSync(file, "utf8")) as { cases: BenchCase[] } | BenchCase[];
  const cases = Array.isArray(parsed) ? parsed : parsed.cases;
  const report = await runBenchmark(cases, (f, top) => findListing(f, top, 5, undefined, { enrich: !v["no-enrich"] }), Number(v.top));
  console.log(v.json ? JSON.stringify(report, null, 2) : formatReport(report));
}

if (process.argv[1]?.endsWith("benchmark.js")) main().catch((e) => { console.error(e); process.exit(1); });
