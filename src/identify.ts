// identify_listing: the whole paginated radius search in one call.
//
// find_listing_building examines at most ~38 parcels per call (Cloudflare's 50-subrequest limit), so a dense circle needs
// 4–9 calls with exclude_refs, and the caller has to carry the state. `sweepListing` does that loop itself: it runs passes
// until the circle is covered (or a stop rule fires), merges the candidates of every pass by parcel — independently of any
// cache — and returns one result. HOW a pass runs is injected, because that is what decides the subrequest budget:
//   - in-process (Node, CLI, or a Worker whose plan allows more subrequests): every pass gets a fresh Budget;
//   - through a service binding to the Worker itself: every pass is its own invocation with its own 50 subrequests.
import { CandidateBuilding, ListingFacts, compareBuildings, roundScore } from "./findListing.js";
import { annotateBayes, annotateAbsolute, rankByFromEnv, type RankBy } from "./bayes.js";
import { scopeOf, roundScores } from "./postProcess.js";

/** What a pass returns: a find_listing_building result (radius mode carries coverage + pagination). */
export interface PassResult {
  candidates: CandidateBuilding[];
  warnings: string[];
  mode?: string;
  subrequestsUsed?: number;
  anomalies?: { parcelRef: string }[];
  coverage?: { filtered?: number; excluded?: number; examined?: number; unexamined?: number; complete?: boolean; partial?: boolean };
  pagination?: { examinedRefs: string[]; nextExcludeRefs: string[]; hasMore: boolean; remaining?: number };
  [k: string]: unknown;
}
export type PassRunner = (facts: ListingFacts, top: number) => Promise<PassResult>;

export const DEFAULT_MAX_PASSES = 6;
export const MAX_PASSES = 12;
/** Candidates kept per pass while merging (the caller's `top` is applied at the end). */
export const SWEEP_TOP = 30;

export type StopReason = "complete" | "high_confidence" | "no_progress" | "max_passes" | "not_paginated" | "pass_limit" | "error";
export interface SweepSummary {
  passes: number;
  stoppedBecause: StopReason;
  perPass: { examined: number; newlyExamined: number; subrequestsUsed?: number; topScore?: number }[];
  parcelsExamined: number;
  complete: boolean;
  how: string;
}

const keyOf = (b: CandidateBuilding) => b.parcelRef ?? `#${b.address ?? b.number}`;
const examinedOf = (b: CandidateBuilding) => (b.cadastre as { examined?: boolean } | undefined)?.examined !== false;

/** Keep, per building, the entry that knows most: an examined one over an unexamined one, then the higher score. Pure. */
export function mergeCandidates(into: Map<string, CandidateBuilding>, cands: CandidateBuilding[]): void {
  for (const b of cands) {
    const have = into.get(keyOf(b));
    if (!have || (examinedOf(b) && !examinedOf(have)) || (examinedOf(b) === examinedOf(have) && b.bestScore > have.bestScore)) into.set(keyOf(b), b);
  }
}

export interface SweepOptions {
  top?: number;
  maxPasses?: number;
  /** Stop as soon as the leading candidate is `high` confidence (an exact certificate match): no need to cover the rest. */
  stopAtHigh?: boolean;
  /** Passes this environment can afford (e.g. a Worker without a self-binding on a 50-subrequest plan: 1). */
  passLimit?: number;
  /** Shown in the summary: "in-process", "service binding"… */
  how?: string;
  rankBy?: RankBy;
}

/**
 * Run passes until the circle is covered or a stop rule fires, and return the last pass's result with the candidates,
 * anomalies and warnings merged over all passes plus a `sweep` summary. A failing pass ends the sweep with what was found so far.
 */
export async function sweepListing(facts: ListingFacts, run: PassRunner, opts: SweepOptions = {}) {
  const top = opts.top ?? 10;
  const limit = Math.max(1, Math.min(opts.maxPasses ?? DEFAULT_MAX_PASSES, MAX_PASSES, opts.passLimit ?? MAX_PASSES));
  const best = new Map<string, CandidateBuilding>();
  const anomalies = new Map<string, { parcelRef: string }>();
  const warnings: string[] = [];
  const perPass: SweepSummary["perPass"] = [];
  const seen = new Set<string>(facts.excludeRefs ?? []);
  let exclude = facts.excludeRefs ?? [];
  let last: PassResult | undefined;
  // Every pass gets the same facts (portalCircles included) and so reports the same circle metadata; keep the first one seen in
  // case the last pass is a thin one (e.g. a failed or non-radius answer).
  let carried: { circleTightening?: unknown; mergedCrossPortalClues?: unknown } = {};
  let stoppedBecause: StopReason = "max_passes";
  // Parcels in scope over the whole sweep: a later pass reports only what is left after its exclusions.
  let inScope: number | undefined;

  for (let i = 0; i < limit; i++) {
    let r: PassResult;
    try {
      r = await run({ ...facts, excludeRefs: exclude.length ? exclude : undefined }, Math.max(top, SWEEP_TOP));
    } catch (e) {
      if (!last) throw e;
      warnings.push(`Pass ${i + 1} failed (${(e as Error).message}): the result covers the first ${i} pass(es) only.`);
      stoppedBecause = "error";
      break;
    }
    last = r;
    carried = { circleTightening: carried.circleTightening ?? r.circleTightening, mergedCrossPortalClues: carried.mergedCrossPortalClues ?? r.mergedCrossPortalClues };
    if (typeof r.coverage?.filtered === "number") inScope = Math.max(inScope ?? 0, r.coverage.filtered + (r.coverage.excluded ?? 0));
    mergeCandidates(best, r.candidates);
    for (const a of r.anomalies ?? []) anomalies.set(a.parcelRef, a);
    for (const w of r.warnings) if (!warnings.includes(w)) warnings.push(w);
    const refs = r.pagination?.examinedRefs ?? [];
    const fresh = refs.filter((x) => !seen.has(x));
    for (const x of refs) seen.add(x);
    const leader = [...best.values()].sort(compareBuildings)[0];
    perPass.push({ examined: r.coverage?.examined ?? refs.length, newlyExamined: fresh.length, subrequestsUsed: r.subrequestsUsed, topScore: leader && roundScore(leader.bestScore) });
    if (!r.pagination) { stoppedBecause = "not_paginated"; break; }
    if (opts.stopAtHigh !== false && leader?.confidence === "high") { stoppedBecause = "high_confidence"; break; }
    if (!r.pagination.hasMore) { stoppedBecause = "complete"; break; }
    if (!fresh.length) { stoppedBecause = "no_progress"; break; }
    exclude = [...new Set([...exclude, ...r.pagination.nextExcludeRefs])];
    if (i === limit - 1) stoppedBecause = opts.passLimit !== undefined && limit === opts.passLimit && limit < (opts.maxPasses ?? DEFAULT_MAX_PASSES) ? "pass_limit" : "max_passes";
  }
  if (!last) throw new Error("no pass ran");

  // One ranking over everything seen. Partial-coverage warnings of the single passes are replaced by one statement.
  const rankBy = opts.rankBy ?? rankByFromEnv();
  roundScores([...best.values()]); // passes may come from anywhere (another invocation)
  let candidates = [...best.values()].sort(compareBuildings);
  if (rankBy === "logodds") annotateBayes(candidates, { rankBy });
  candidates = candidates.slice(0, top);
  annotateBayes(candidates, { rankBy, certNumber: last.mode === "cert_number" });
  const examined = seen.size - (facts.excludeRefs?.length ?? 0);
  const complete = stoppedBecause === "complete" || (stoppedBecause === "not_paginated" && !last.coverage?.partial);
  const filtered = inScope;
  const coverage = last.coverage && typeof filtered === "number"
    ? { ...last.coverage, filtered, excluded: 0, examined: Math.min(seen.size, filtered), unexamined: complete ? 0 : Math.max(0, filtered - seen.size), partial: !complete, complete, remaining: complete ? 0 : Math.max(0, filtered - seen.size) }
    : last.coverage;
  const merged = {
    ...last, candidates, coverage,
    ...(last.circleTightening === undefined && carried.circleTightening !== undefined ? { circleTightening: carried.circleTightening } : {}),
    ...(last.mergedCrossPortalClues === undefined && carried.mergedCrossPortalClues !== undefined ? { mergedCrossPortalClues: carried.mergedCrossPortalClues } : {}),
  };
  const calibration = annotateAbsolute(candidates, scopeOf(merged, facts.newBuild), { rankBy });
  const sweep: SweepSummary = { passes: perPass.length, stoppedBecause, perPass, parcelsExamined: examined, complete, how: opts.how ?? "in-process" };
  const kept = warnings.filter((w) => !/^Partial coverage: examined/.test(w));
  if (!complete && stoppedBecause !== "high_confidence" && last.pagination)
    kept.push(`Sweep stopped (${stoppedBecause.replace(/_/g, " ")}) after ${perPass.length} pass(es): ${examined} parcels examined${typeof filtered === "number" ? ` of ${filtered}` : ""}. Call identify_listing again with exclude_refs = pagination.nextExcludeRefs to continue.`);
  return {
    ...merged,
    ...(anomalies.size ? { anomalies: [...anomalies.values()], anomaliesTotal: anomalies.size } : {}),
    warnings: kept,
    calibration,
    sweep,
    ...(last.pagination ? { pagination: { ...last.pagination, examinedRefs: [...seen], nextExcludeRefs: [...new Set([...exclude, ...seen])], hasMore: !complete && last.pagination.hasMore, rankingScope: "merged by identify_listing over every pass" } } : {}),
    subrequestsUsed: perPass.reduce((a, p) => a + (p.subrequestsUsed ?? 0), 0),
  };
}

/** How many in-process passes a platform subrequest limit affords (each pass budgets `perPass`). Pure. */
export const passesAffordable = (platformLimit: number, preSpent: number, perPass: number) => Math.max(1, Math.floor((platformLimit - preSpent) / perPass));

export type IdentifyResult = Awaited<ReturnType<typeof sweepListing>>;
