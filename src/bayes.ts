// Likelihood-ratio / log-odds view of the ranking.
//
// The integer `score` (kept unchanged, it is what existing clients sort and read) is a points system. Here every piece of evidence
// is also expressed as a likelihood ratio  LR = P(evidence | this is the listing's building) / P(evidence | it is another building
// on the street / in the circle),  and the naive-Bayes sum  logOdds = Σ ln LR  is reported as a diagnostic. relativeShare /
// probability are NOT derived from it (that disagreed with the sort order) but from the ranking score: see annotateBayes.
// LRs below are expert priors (derived from how often each fact agrees for the right vs. a random neighbouring building in
// ICAEN data); `npm run benchmark` measures top-1 / top-5 accuracy, Brier score and log-loss so they can be re-fitted on real
// ground truth. Independence between facts is assumed (kWh and CO₂ are strongly correlated, hence the modest CO₂ LRs).
import type { Signals, CandidateBuilding } from "./findListing.js";
import { requestContext } from "./context.js";

export interface Evidence {
  signal: string;
  lr: number;
  logLr: number; // natural log, 2 decimals
}

export const LR_DEFAULTS = {
  kwhExact: 60, kwhClose: 12, kwhMiss: 0.2,
  co2Exact: 12, co2Close: 5, co2Miss: 0.4,
  letterMatch: 2.2, letterMiss: 0.1,
  areaFits: 7, areaClose: 2.2, areaMiss: 0.15,
  floorMatch: 5, floorNear: 1.6, floorMiss: 0.15,
  yearExact: 4, yearClose: 1.8, yearMiss: 0.3,
  heatingMatch: 1.8, heatingMiss: 0.4,
  cadFloorYes: 1.3, cadFloorNo: 0.05,
  cadM2Fits: 3, cadM2Close: 1.4, cadM2Miss: 0.3,
  rarityUnique: 20, rarityFew: 4,
  poiWithin: 4, poiNear: 1.2, poiOutside: 0.25,
  shopMatch: 6, shopOther: 0.7, shopNone: 0.5,
  hutHeavy: 0.4, hutSome: 0.8,
  elevatorUnlikely: 0.4, elevatorLikely: 1.2,
  recencyFresh: 2.2, recencyRecent: 1.4,
  reasonMatch: 1.3,
  unitM2Fits: 4, unitM2Close: 1.5, unitM2Miss: 0.3,
  // Distance from the pin: neutral until fitted on real listings (how far portal pins sit from the true address is not known yet).
  distNear: 1, distMid: 1, distFar: 1,
  // Prior probability (not a ratio) that the true building is not among the buildings a search can score at all: outside the
  // circle, an empty plot, another use, an undivided block. A guess until `fit:lr` measures it (1 − found / cases).
  priorOutOfScope: 0.15, priorOutOfScopeNewBuild: 0.5,
  structureExact: 4, structureNear: 3, structureLoose: 2,
  certNumber: 1e6,
} as const;
export type LrKey = keyof typeof LR_DEFAULTS;
const processTable: Record<LrKey, number> = { ...LR_DEFAULTS };
const tableNow = () => (requestContext()?.lr as Record<LrKey, number> | undefined) ?? processTable;
/**
 * The likelihood ratios in use: the expert defaults, optionally replaced by fitted values (see applyLrOverrides, `npm run fit:lr`).
 * Reads and writes go to the current request's table when one is set (context.ts), else to the process-wide one.
 */
export const LR_TABLE: Record<LrKey, number> = new Proxy(processTable, {
  get: (_t, k) => tableNow()[k as LrKey],
  set: (_t, k, v) => { tableNow()[k as LrKey] = v as number; return true; },
  has: (_t, k) => k in tableNow(),
  ownKeys: () => Reflect.ownKeys(tableNow()),
  getOwnPropertyDescriptor: (_t, k) => Reflect.getOwnPropertyDescriptor(tableNow(), k),
});

/** A complete table: the defaults with the valid entries of `over` on top. For RequestContext.lr. Pure. */
export function lrTableWith(over: Partial<Record<string, number>> | undefined): Record<LrKey, number> {
  const t: Record<LrKey, number> = { ...LR_DEFAULTS };
  for (const [k, v] of Object.entries(over ?? {}))
    if (k in LR_DEFAULTS && k !== "certNumber" && typeof v === "number" && Number.isFinite(v) && v > 0) t[k as LrKey] = v;
  return t;
}

/** Replace likelihood ratios with fitted ones (unknown keys and non-positive values are ignored; certNumber is never changed). */
export function applyLrOverrides(over: Partial<Record<string, number>> | undefined): LrKey[] {
  const changed: LrKey[] = [];
  for (const [k, v] of Object.entries(over ?? {})) {
    if (!(k in LR_DEFAULTS) || k === "certNumber" || typeof v !== "number" || !Number.isFinite(v) || v <= 0) continue;
    LR_TABLE[k as LrKey] = v;
    changed.push(k as LrKey);
  }
  return changed;
}
export const resetLrTable = () => void Object.assign(LR_TABLE, LR_DEFAULTS);

/** What the candidate list is sorted by: the integer points score (default) or the naive-Bayes log-odds of the evidence. */
export type RankBy = "score" | "logodds";
export const rankByFromEnv = (): RankBy => requestContext()?.rankBy ?? (/^log-?odds$/i.test(process.env.RANK_BY ?? "") ? "logodds" : "score");


export const ev = (signal: string, lr: number): Evidence => ({ signal, lr, logLr: Math.round(Math.log(lr) * 100) / 100 });

/** Evidence implied by the certificate + parcel signals of one candidate. Pure. */
export function evidenceFromSignals(s: Signals | undefined): Evidence[] {
  if (!s) return [];
  const T = LR_TABLE;
  const out: Evidence[] = [];
  const pick = <K extends string>(v: K | undefined, name: string, map: Partial<Record<K, number>>) => {
    const lr = v !== undefined ? map[v] : undefined;
    if (lr !== undefined && lr !== 1) out.push(ev(`${name} ${v}`, lr)); // a ratio of exactly 1 says nothing: not listed
  };
  pick(s.kwh, "kWh/m²", { exact: T.kwhExact, close: T.kwhClose, miss: T.kwhMiss });
  pick(s.co2, "CO₂", { exact: T.co2Exact, close: T.co2Close, miss: T.co2Miss });
  pick(s.letter, "letter", { match: T.letterMatch, miss: T.letterMiss });
  pick(s.area, "area", { fits: T.areaFits, close: T.areaClose, miss: T.areaMiss });
  pick(s.floor, "floor", { match: T.floorMatch, near: T.floorNear, miss: T.floorMiss });
  pick(s.year, "year", { exact: T.yearExact, close: T.yearClose, miss: T.yearMiss });
  pick(s.heating, "heating fuel", { match: T.heatingMatch, miss: T.heatingMiss });
  pick(s.recency, "certificate date", { fresh: T.recencyFresh, recent: T.recencyRecent });
  pick(s.reason, "certificate reason", { match: T.reasonMatch });
  pick(s.unitM2, "certified unit's built m²", { fits: T.unitM2Fits, close: T.unitM2Close, miss: T.unitM2Miss });
  pick(s.distance, "distance from the pin", { near: T.distNear, mid: T.distMid, far: T.distFar });
  pick(s.floorExists, "Cadastre floor exists", { yes: T.cadFloorYes, no: T.cadFloorNo });
  pick(s.m2OnFloor, "Cadastre m² on floor", { fits: T.cadM2Fits, close: T.cadM2Close, miss: T.cadM2Miss });
  return out;
}

/** Signal value -> LR_TABLE key, for every signal that enters logOdds. The fitter counts and tunes these keys. */
export const SIGNAL_KEYS: { [K in keyof Signals]?: Record<string, LrKey> } = {
  kwh: { exact: "kwhExact", close: "kwhClose", miss: "kwhMiss" },
  co2: { exact: "co2Exact", close: "co2Close", miss: "co2Miss" },
  letter: { match: "letterMatch", miss: "letterMiss" },
  area: { fits: "areaFits", close: "areaClose", miss: "areaMiss" },
  floor: { match: "floorMatch", near: "floorNear", miss: "floorMiss" },
  year: { exact: "yearExact", close: "yearClose", miss: "yearMiss" },
  heating: { match: "heatingMatch", miss: "heatingMiss" },
  recency: { fresh: "recencyFresh", recent: "recencyRecent" },
  reason: { match: "reasonMatch" },
  unitM2: { fits: "unitM2Fits", close: "unitM2Close", miss: "unitM2Miss" },
  distance: { near: "distNear", mid: "distMid", far: "distFar" },
  floorExists: { yes: "cadFloorYes", no: "cadFloorNo" },
  m2OnFloor: { fits: "cadM2Fits", close: "cadM2Close", miss: "cadM2Miss" },
};
/** LR_TABLE keys a candidate's signals trigger. Pure. */
export function lrKeysOf(s: Signals | undefined): LrKey[] {
  const out: LrKey[] = [];
  for (const [name, map] of Object.entries(SIGNAL_KEYS)) {
    const v = (s as Record<string, string | undefined> | undefined)?.[name];
    const k = v !== undefined ? map?.[v] : undefined;
    if (k) out.push(k);
  }
  return out;
}

/** Softmax over log-odds (numerically stable). Pure. */
export function softmax(logOdds: number[]): number[] {
  if (!logOdds.length) return [];
  const m = Math.max(...logOdds);
  const e = logOdds.map((x) => Math.exp(x - m));
  const sum = e.reduce((a, b) => a + b, 0);
  return e.map((x) => x / sum);
}

/** Score points per e-fold of share: a 10-point lead means ≈2.7× the share of the next candidate. */
export const SHARE_TEMPERATURE = 10;

/**
 * Attach `evidence`, `logOdds`, `relativeShare` and `probability` to every candidate (mutates). The share is a softmax of the
 * ranking score (`bestScore`, the figure the list is sorted by) / SHARE_TEMPERATURE, so it never increases down the list.
 * `evidence` / `logOdds` are diagnostics only. `extra` evidence (rarity, POI, HUT, shop, ...) is read from
 * `b.extraEvidence`. A direct certificate-number match is conclusive evidence.
 */
export function annotateBayes(buildings: CandidateBuilding[], opts: { certNumber?: boolean; rankBy?: RankBy } = {}): CandidateBuilding[] {
  for (const b of buildings) {
    const evidence = [...(opts.certNumber ? [ev("ICAEN certificate number", LR_TABLE.certNumber)] : []), ...evidenceFromSignals(b.signals), ...(b.extraEvidence ?? [])];
    b.evidence = evidence;
    b.logOdds = Math.round(evidence.reduce((a, e) => a + e.logLr, 0) * 100) / 100;
  }
  if (opts.rankBy === "logodds") {
    // Opt-in: the list is ordered by the evidence itself (ties keep the points order), and the share follows the same figure.
    const order = new Map(buildings.map((b, i) => [b, i]));
    buildings.sort((a, b) => (b.logOdds ?? 0) - (a.logOdds ?? 0) || order.get(a)! - order.get(b)!);
    const q = softmax(buildings.map((b) => b.logOdds ?? 0));
    buildings.forEach((b, i) => { b.relativeShare = b.probability = Math.round(q[i] * 1000) / 1000; });
    return buildings;
  }
  const p = softmax(buildings.map((b) => (b.bestScore ?? 0) / SHARE_TEMPERATURE));
  buildings.forEach((b, i) => { b.relativeShare = b.probability = Math.round(p[i] * 1000) / 1000; });
  return buildings;
}

// ---------- absolute share: "how likely is it that this building is the one — or that none of these is?" ----------
/** How many buildings the truth could be among: all in scope, how many of them were never examined, how many are returned. */
export interface Scope { inScope: number; unexamined: number; newBuild?: boolean }

export interface Calibration {
  /** Probability that the true building is NOT one of the returned candidates. */
  noneOfThese: number;
  basis: { returned: number; inScope: number; unexamined: number; scoredNotReturned: number; priorOutOfScope: number };
  note: string;
}

/**
 * Attach `absoluteShare` to every candidate and return the calibration block. Naive Bayes over one hypothesis per building:
 * a returned candidate weighs exp(logOdds); a building that was not examined, or scored but not returned, weighs 1 (no evidence
 * either way — for the not-returned ones that is an upper bound, so the result errs towards "none of these"); and the
 * out-of-scope hypothesis gets the prior mass q, i.e. the weight q / (1 − q) × buildings in scope. Call after annotateBayes.
 * When the list is ordered by points (annotateBayes ran and rankBy is not "logodds"), the mass of the returned candidates
 * (1 − noneOfThese) is split like relativeShare instead, so that absoluteShare never increases down the list.
 * The figure is only as good as the likelihood ratios: with the unfitted defaults, read it as rough. Mutates the candidates.
 */
export function annotateAbsolute(buildings: CandidateBuilding[], scope: Scope, opts: { rankBy?: RankBy } = {}): Calibration {
  const q = Math.min(0.95, Math.max(0.001, scope.newBuild ? LR_TABLE.priorOutOfScopeNewBuild : LR_TABLE.priorOutOfScope));
  const inScope = Math.max(scope.inScope, buildings.length, 1);
  const unexamined = Math.min(Math.max(0, scope.unexamined), inScope);
  const notReturned = Math.max(0, inScope - unexamined - buildings.length);
  // work relative to the strongest candidate so exp() cannot overflow (a certificate-number match has ln LR ≈ 14)
  const top = Math.max(0, ...buildings.map((b) => b.logOdds ?? 0));
  const w = buildings.map((b) => Math.exp((b.logOdds ?? 0) - top));
  const rest = (unexamined + notReturned + (q / (1 - q)) * inScope) * Math.exp(-top);
  const z = w.reduce((a, x) => a + x, 0) + rest;
  const sumW = w.reduce((a, x) => a + x, 0);
  const byPoints = opts.rankBy !== "logodds" && buildings.some((b) => b.relativeShare !== undefined);
  const p = byPoints ? softmax(buildings.map((b) => (b.bestScore ?? 0) / SHARE_TEMPERATURE)) : undefined;
  buildings.forEach((b, i) => { b.absoluteShare = Math.round((p ? (sumW / z) * p[i] : w[i] / z) * 1000) / 1000; });
  return {
    noneOfThese: Math.round((rest / z) * 1000) / 1000,
    basis: { returned: buildings.length, inScope, unexamined, scoredNotReturned: notReturned, priorOutOfScope: q },
    note: "absoluteShare = this building's probability of being the listing's, counting the buildings not examined or not returned and the chance that the true building cannot be scored at all (noneOfThese). It rests on the likelihood ratios in bayes.ts: expert defaults until fitted with `npm run fit:lr`, so treat it as rough. When candidates are ranked by points, absoluteShare splits 1 − noneOfThese in proportion to relativeShare, so it never increases down the list. relativeShare only compares the returned candidates.",
  };
}

export const SCORING_NOTE =
  "relativeShare (also returned as probability) is only each candidate's share among the returned candidates, computed from the ranking " +
  `score the list is sorted by: exp(score/${SHARE_TEMPERATURE}) / Σ exp(score/${SHARE_TEMPERATURE}) (logOdds / evidence are diagnostics and do not enter it). It is NOT an absolute ` +
  "certainty that a building is the right one: the true building may not be in this list at all. Judge by confidence, confidenceWhy and the evidence.";

/** The top-level note for a response; says so explicitly when radius coverage is partial. Pure. */
export function scoringNote(coverage?: { filtered: number; examined: number; partial: boolean }): string {
  if (!coverage?.partial) return SCORING_NOTE;
  return `${SCORING_NOTE} Radius coverage is PARTIAL here (${coverage.examined} of ${coverage.filtered} filtered parcels examined), so relativeShare says even less about certainty.`;
}

// ---------- calibration metrics (used by the benchmark) ----------
/** Brier score of P(top-1 is right): mean (p - hit)². Lower is better; always-0.5 scores 0.25. */
export function brier(preds: { p: number; hit: boolean }[]): number {
  return preds.length ? preds.reduce((a, x) => a + (x.p - (x.hit ? 1 : 0)) ** 2, 0) / preds.length : NaN;
}
export function logLoss(preds: { p: number; hit: boolean }[]): number {
  const eps = 1e-6;
  return preds.length ? preds.reduce((a, x) => a - Math.log(Math.min(1 - eps, Math.max(eps, x.hit ? x.p : 1 - x.p))), 0) / preds.length : NaN;
}
