// Benchmark harness: how often is the listing's true building ranked first / in the top 5?
//
//   npm run build
//   node dist/scripts/benchmark.js [fixtures.json] [--top 10] [--no-enrich] [--json]      run (live Socrata / Cadastre, ≈ 45 requests per case)
//   node dist/scripts/benchmark.js --generate 8 --out fixtures/benchmark.sample.json       sample real ICAEN certificates -> 3 cases each
//   node dist/scripts/benchmark.js --from-listings fixtures/listings.real.json --out fixtures/benchmark.real.json
//                                                                                          real listings with a known address -> blind radius cases
//   node dist/scripts/benchmark.js --add-listing '{"id":"idealista-1","address":"Carrer de Huelva 67, Barcelona","facts":{"areaM2":106,"floor":"3"}}'
//                                                                                          append / replace one verified listing in fixtures/listings.real.json (--file to change it)
//   node dist/scripts/benchmark.js fixtures/benchmark.real.json --dump bench.dump.json     also record every candidate's evidence (input of `npm run fit:lr`)
//   node dist/scripts/benchmark.js fixtures/benchmark.real.json --rank logodds             rank by the evidence log-odds instead of the points score
//
// A case = listing facts WITHOUT the house number + the truth (parcel ref and/or house number). Reports top-1 / top-5 accuracy, MRR,
// and calibration of `probability` (Brier score and log-loss of "the top candidate is right"), overall and per confidence level.
// Fixtures generated from the register are a sanity check, not an independent ground truth: replace/extend them with listings whose
// address you verified (same JSON shape).
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { findListing, ListingFacts, CandidateBuilding, normNumber, streetTokens, deaccent } from "../findListing.js";
import { brier, logLoss, lrKeysOf, type LrKey, type RankBy } from "../bayes.js";
import { initNodeData } from "../nodeData.js";
import { findBarri } from "../barris.js";
import { pinKindFor } from "../portalMetadata.js";
import { geocode } from "../geocode.js";
import { RealListing, normaliseListing, addListing } from "../groundTruth.js";
import { existsSync } from "node:fs";
import { clearMemoryCache } from "../cache.js";
import { replayStats, initReplayCache, formatReplayStats } from "../replayCache.js";
import { fetchAddresses, resolvePortal } from "../cadastreAddress.js";
import { bboxAround } from "../geo.js";
export type { RealListing } from "../groundTruth.js";
import { parcelFromCoords, coordsFromRef, queryRef } from "../cadastre.js";

export interface BenchCase {
  id: string;
  note?: string;
  /** Listing type, for the per-category breakdown: "second-hand", "new-build", "undivided", "no-energy"… */
  category?: string;
  facts: ListingFacts;
  truth: { parcelRef?: string; number?: string };
}

export interface CaseResult { id: string; category?: string; rank?: number; confidence?: string; probability?: number; error?: string; inAnomalies?: boolean }

/** What the fitter needs of one candidate: is it the truth, which LR keys its signals trigger, and the log-odds of everything else. */
export interface DumpCandidate { hit: boolean; score: number; keys: LrKey[]; extra: number; address?: string }
export interface DumpCase { id: string; category?: string; candidates: DumpCandidate[] }

/** Evidence of every returned candidate, for offline fitting (no network needed afterwards). Pure. */
export function dumpCase(c: BenchCase, cands: CandidateBuilding[]): DumpCase {
  return {
    id: c.id,
    ...(c.category ? { category: c.category } : {}),
    candidates: cands.map((b) => ({
      hit: isHit(b, c.truth),
      score: b.bestScore,
      keys: lrKeysOf(b.signals),
      extra: Math.round((b.extraEvidence ?? []).reduce((a, e) => a + e.logLr, 0) * 100) / 100,
      ...(b.address ? { address: b.address } : {}),
    })),
  };
}
export interface BenchReport {
  cases: number;
  evaluated: number;
  top1: number;
  top5: number;
  top3: number;
  top1Rate: number;
  top3Rate: number;
  top5Rate: number;
  /** Truth not ranked, but listed under `anomalies` (undivided building, empty plot, other use, pre-filtered). */
  inAnomalies: number;
  byCategory: Record<string, { n: number; top1: number; top3: number; inAnomalies: number }>;
  mrr: number;
  brier: number;
  logLoss: number;
  byConfidence: Record<string, { n: number; top1: number }>;
  results: CaseResult[];
}

export type Finder = (facts: ListingFacts, top: number) => Promise<{ candidates: CandidateBuilding[]; anomalies?: { parcelRef: string }[] }>;

/** Is `c` the truth? Parcel ref (14 chars) when both known, else house number. Pure. */
export function isHit(c: CandidateBuilding, truth: BenchCase["truth"]): boolean {
  if (truth.parcelRef && c.parcelRef) return c.parcelRef.slice(0, 14).toUpperCase() === truth.parcelRef.slice(0, 14).toUpperCase();
  if (truth.number) return normNumber(c.number) === normNumber(truth.number);
  return false;
}

/**
 * The facts of a case, with the barri the portal stated: Habitaclia cases carry it as the second part of their note
 * ("district; barri; url"). Anything that is not one of the official barris is ignored. Needs the barri data loaded.
 */
export function factsOf(c: BenchCase): ListingFacts {
  const barri = c.note?.split("; ")[1];
  const f = !c.facts.neighbourhood && findBarri(barri) ? { ...c.facts, neighbourhood: barri } : c.facts;
  // The portal is known from the case id; cases with a made-up pin (the pisos.com set) carry no portal page and get no pin kind.
  const portal = c.id.split("-")[0];
  const shown = (c as { idealistaMeta?: { addressVisibility?: string } }).idealistaMeta?.addressVisibility === "EXACT" || /portal pin \(EXACT\)/.test(c.note ?? "");
  const madeUp = /pin = truth moved/.test(c.note ?? "");
  const kind = f.pinKind ?? (madeUp || f.lat === undefined || f.lon === undefined ? undefined : pinKindFor(portal, f.lat, f.lon, shown));
  return kind ? { ...f, pinKind: kind } : f;
}

/** 1-based rank of the truth among the candidates, or undefined. Pure. */
export const rankOf = (cands: CandidateBuilding[], truth: BenchCase["truth"]) => {
  const i = cands.findIndex((c) => isHit(c, truth));
  return i < 0 ? undefined : i + 1;
};

export async function runBenchmark(cases: BenchCase[], find: Finder, top = 10, dump?: DumpCase[]): Promise<BenchReport> {
  const results: CaseResult[] = [];
  for (const c of cases) {
    // every case is an independent search: nothing cached by an earlier case may widen what this one examines
    clearMemoryCache();
    try {
      const r = await find(factsOf(c), top);
      const first = r.candidates[0];
      const rank = rankOf(r.candidates, c.truth);
      const ref = c.truth.parcelRef?.slice(0, 14).toUpperCase();
      const inAnomalies = !rank && !!ref && !!r.anomalies?.some((a) => a.parcelRef.toUpperCase() === ref);
      results.push({ id: c.id, ...(c.category ? { category: c.category } : {}), rank, confidence: first?.confidence, probability: first?.probability, ...(inAnomalies ? { inAnomalies } : {}) });
      dump?.push(dumpCase(c, r.candidates));
    } catch (e) {
      results.push({ id: c.id, error: (e as Error).message });
    }
  }
  const ok = results.filter((r) => !r.error);
  const top1 = ok.filter((r) => r.rank === 1).length;
  const top3 = ok.filter((r) => r.rank !== undefined && r.rank <= 3).length;
  const top5 = ok.filter((r) => r.rank !== undefined && r.rank <= 5).length;
  const byCategory: BenchReport["byCategory"] = {};
  for (const r of ok) {
    const k = r.category ?? "uncategorised";
    byCategory[k] ??= { n: 0, top1: 0, top3: 0, inAnomalies: 0 };
    byCategory[k].n++;
    if (r.rank === 1) byCategory[k].top1++;
    if (r.rank !== undefined && r.rank <= 3) byCategory[k].top3++;
    if (r.inAnomalies) byCategory[k].inAnomalies++;
  }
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
    top3,
    top5,
    inAnomalies: ok.filter((r) => r.inAnomalies).length,
    byCategory,
    top3Rate: ok.length ? top3 / ok.length : NaN,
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
    `top-1: ${r.top1}/${r.evaluated} = ${pct(r.top1Rate)}    top-3: ${r.top3}/${r.evaluated} = ${pct(r.top3Rate)}    top-5: ${r.top5}/${r.evaluated} = ${pct(r.top5Rate)}    MRR: ${Number.isNaN(r.mrr) ? "n/a" : r.mrr.toFixed(3)}`,
    ...(r.inAnomalies ? [`not ranked but listed under anomalies: ${r.inAnomalies}`] : []),
    ...(Object.keys(r.byCategory).length > 1 || !r.byCategory.uncategorised ? Object.entries(r.byCategory).map(([k, v]) => `  ${k}: top-1 ${v.top1}/${v.n}, top-3 ${v.top3}/${v.n}${v.inAnomalies ? `, in anomalies ${v.inAnomalies}` : ""}`) : []),
    `calibration of P(top-1 correct): Brier ${Number.isNaN(r.brier) ? "n/a" : r.brier.toFixed(3)}   log-loss ${Number.isNaN(r.logLoss) ? "n/a" : r.logLoss.toFixed(3)}`,
    ...Object.entries(r.byConfidence).map(([k, v]) => `  confidence ${k}: ${v.top1}/${v.n} top-1 correct`),
  ];
  for (const x of r.results) lines.push(`  ${x.error ? "ERR " : x.rank === 1 ? "ok  " : x.rank ? `#${x.rank}  ` : x.inAnomalies ? "anom" : "miss"} ${x.id}${x.error ? `  ${x.error}` : ""}`);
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

// ---------- cases from real listings whose address is known ----------
/** Deterministic pseudo-random in [0, 1) from a string (FNV-1a), so the same listing always gets the same blind pin. Pure. */
export function hash01(s: string, salt = ""): number {
  let h = 0x811c9dc5;
  for (const ch of salt + s) { h ^= ch.codePointAt(0)!; h = Math.imul(h, 0x01000193) >>> 0; }
  return h / 0x100000000;
}

/** The blind pin of a listing: its true position moved 85–110 m in a direction fixed by the listing id. Pure. */
export function offsetPin(lat: number, lon: number, id: string): { lat: number; lon: number; offsetM: number } {
  const bearing = hash01(id, "bearing") * 2 * Math.PI;
  const offsetM = 85 + hash01(id, "distance") * 25;
  const dLat = (offsetM * Math.cos(bearing)) / 111_320;
  const dLon = (offsetM * Math.sin(bearing)) / (111_320 * Math.cos((lat * Math.PI) / 180));
  return { lat: +(lat + dLat).toFixed(6), lon: +(lon + dLon).toFixed(6), offsetM: Math.round(offsetM) };
}

/** A blind benchmark case from a listing whose true parcel and position are known. Pure. */
export function caseFromListing(l: RealListing, truth: { parcelRef: string; lat: number; lon: number; number?: string }): BenchCase {
  const pin = l.pin ?? { ...offsetPin(truth.lat, truth.lon, l.id), radiusM: 180 };
  const { certNumber, numberFrom, numberTo, ...facts } = l.facts;
  return {
    id: l.id,
    ...(l.category ? { category: l.category } : {}),
    note: [l.note, l.pin ? "portal pin" : `pin = truth moved ${(pin as { offsetM?: number }).offsetM} m`].filter(Boolean).join("; "),
    facts: { ...facts, lat: pin.lat, lon: pin.lon, radiusM: facts.radiusM ?? pin.radiusM ?? 180 },
    truth: { parcelRef: truth.parcelRef, ...(truth.number ? { number: truth.number } : {}) },
  };
}

/** Words the Cadastre often leaves out or abbreviates in a street name. */
const WEAK_STREET_WORDS = new Set(["GRAN", "GENERAL", "DOCTOR", "MARQUES", "COMTE"]);
const truthTokens = (address: string) => {
  const toks = streetTokens(address.replace(/\s+\d+[A-Za-z]?\s*(,.*)?$/, "").replace(/·/g, " "));
  const strong = toks.filter((t) => !WEAK_STREET_WORDS.has(t));
  return strong.length ? strong : toks;
};

/**
 * The parcel and position of a listing's known address. A wrong truth would silently corrupt the benchmark, so without an explicit
 * parcel_ref the parcel must be confirmed: the Cadastre address layer has that portal on that street, or else the parcel at the
 * geocoded point carries that street and number. Otherwise undefined.
 */
async function resolveTruth(l: RealListing, number: string | undefined): Promise<{ parcelRef: string; lat: number; lon: number } | undefined> {
  const given = l.parcelRef?.slice(0, 14).toUpperCase();
  if (given) {
    const pos = await coordsFromRef(given);
    if (pos.lat !== undefined && pos.lon !== undefined) return { parcelRef: given, lat: pos.lat, lon: pos.lon };
  }
  if (!l.address || !number) return undefined;
  const g = await geocode(l.address);
  if (!g) return undefined;
  const toks = truthTokens(l.address);
  // the address service fails for some boxes: the two other confirmations below still apply
  const points = await fetchAddresses(bboxAround(g.lat, g.lon, 200)).catch(() => []);
  const hit = resolvePortal(points, toks, number, g);
  if (hit && (!given || given === hit.parcelRef)) return { parcelRef: hit.parcelRef, lat: hit.lat, lon: hit.lon };
  const ref = given ?? (await parcelFromCoords(g.lat, g.lon)).ref;
  if (!ref) return undefined;
  const at = await coordsFromRef(ref);
  if (at.lat === undefined || at.lon === undefined) return undefined;
  const onStreet = (s: string | undefined) => { const text = deaccent(s ?? "").toUpperCase().replace(/[^A-Z0-9]+/g, " "); return toks.every((t) => text.includes(t)); };
  const registered = Number(deaccent(at.address ?? "").match(/\s(\d+)[A-Z]?\s+BARCELONA/i)?.[1] ?? NaN);
  const want = Number(number.replace(/\D/g, ""));
  const ok = { parcelRef: ref, lat: at.lat, lon: at.lon };
  if (onStreet(at.address) && (registered === want || portalInRange(g.label, registered, want))) return ok;
  // a building with several entrances is filed under one of them: its unit list names them all
  const dn = await queryRef(ref);
  return [...dn.units, ...dn.list].some((u) => onStreet(u.street ?? u.address) && Number(u.portal) === want) ? ok : undefined;
}

/** Does the geocoder's label ("Carrer de Calàbria 142-144, Barcelona") give one building a number range holding both numbers? Pure. */
export function portalInRange(label: string, a: number, b: number): boolean {
  const m = label.match(/\s(\d+)-(\d+)[A-Za-z]?\s*(,|$)/);
  return !!m && [a, b].every((n) => n >= Number(m[1]) && n <= Number(m[2]));
}

async function fromListings(file: string, out: string) {
  const parsed = JSON.parse(readFileSync(file, "utf8")) as { listings: RealListing[] } | RealListing[];
  const listings = Array.isArray(parsed) ? parsed : parsed.listings;
  const cases: BenchCase[] = [];
  const skipped: string[] = [];
  for (const l of listings) {
    try {
      const number = l.address?.match(/(\d+[A-Za-z]?)\s*(?:,|$)/)?.[1];
      const t = await resolveTruth(l, number);
      if (!t) { skipped.push(`${l.id}: the Cadastre does not confirm ${l.address ?? l.parcelRef}`); continue; }
      cases.push(caseFromListing(l, { ...t, number }));
    } catch (e) {
      skipped.push(`${l.id}: lookup failed: ${(e as Error).message}`);
    }
  }
  for (const s of skipped) console.warn(`skipped ${s}`);
  writeFileSync(out, JSON.stringify({ description: `Blind cases from ${listings.length} real listings with a verified address (${file}): house number hidden, pin moved 85–110 m unless the portal pin was recorded.`, cases }, null, 2));
  console.log(`wrote ${cases.length} of ${listings.length} cases to ${out}`);
}

async function main() {
  const { values: v, positionals } = parseArgs({
    allowPositionals: true,
    options: { top: { type: "string", default: "10" }, "no-enrich": { type: "boolean", default: false }, json: { type: "boolean", default: false }, generate: { type: "string" }, out: { type: "string" }, "from-listings": { type: "string" }, dump: { type: "string" }, rank: { type: "string" }, "add-listing": { type: "string" }, file: { type: "string", default: "fixtures/listings.real.json" } },
  });
  if (v["add-listing"]) {
    // the JSON itself, or "-" to read it from stdin (what `record_ground_truth` returns as `entry`)
    const raw = v["add-listing"] === "-" ? readFileSync(0, "utf8") : v["add-listing"];
    const parsed = JSON.parse(raw) as { entry?: unknown };
    const entry = normaliseListing((parsed.entry ?? parsed) as Parameters<typeof normaliseListing>[0]);
    const current = existsSync(v.file!) ? JSON.parse(readFileSync(v.file!, "utf8")) : undefined;
    const next = addListing(current, entry);
    writeFileSync(v.file!, JSON.stringify(next, null, 2) + "\n");
    return console.log(`${entry.id} saved: ${next.listings.length} listings in ${v.file}`);
  }
  if (v.generate) return generate(Number(v.generate), v.out ?? "fixtures/benchmark.sample.json");
  if (v["from-listings"]) initReplayCache(process.env);
  if (v["from-listings"]) {
    await fromListings(v["from-listings"], v.out ?? "fixtures/benchmark.real.json");
    const stats = replayStats();
    if (stats) console.error(formatReplayStats(stats));
    return;
  }
  initNodeData();
  const file = positionals[0] ?? "fixtures/benchmark.sample.json";
  const parsed = JSON.parse(readFileSync(file, "utf8")) as { cases: BenchCase[] } | BenchCase[];
  const cases = Array.isArray(parsed) ? parsed : parsed.cases;
  const rankBy: RankBy | undefined = v.rank ? (/^log-?odds$/i.test(v.rank) ? "logodds" : "score") : undefined;
  const dump: DumpCase[] | undefined = v.dump ? [] : undefined;
  // The dump keeps a wide candidate list (30): the fitter needs the buildings the truth competes with, not only the top 10.
  const report = await runBenchmark(cases, (f, top) => findListing(f, dump ? Math.max(top, 30) : top, 5, undefined, { enrich: !v["no-enrich"], rankBy }), Number(v.top), dump);
  if (dump) { writeFileSync(v.dump!, JSON.stringify({ cases: dump })); console.error(`wrote the evidence of ${dump.length} cases to ${v.dump}`); }
  const rs = replayStats();
  if (rs) console.error(formatReplayStats(rs));
  console.log(v.json ? JSON.stringify({ ...report, ...(rs ? { replayCache: rs } : {}) }, null, 2) : formatReport(report));
}

if (process.argv[1]?.endsWith("benchmark.js")) main().catch((e) => { console.error(e); process.exit(1); });
