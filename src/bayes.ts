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
  structureExact: 4, structureNear: 3, structureLoose: 2,
  certNumber: 1e6,
} as const;
export type LrKey = keyof typeof LR_DEFAULTS;
/** The likelihood ratios in use: the expert defaults, optionally replaced by fitted values (see applyLrOverrides, `npm run fit:lr`). */
export const LR_TABLE: Record<LrKey, number> = { ...LR_DEFAULTS };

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
export const rankByFromEnv = (): RankBy => (/^log-?odds$/i.test(process.env.RANK_BY ?? "") ? "logodds" : "score");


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
