// Glue for the four location signals added on top of the core search: what to prepare before it (cross-portal address,
// subrequests to hold back) and what to apply after the open-data enrichment (leaked address, named places, views, fee).
import { Budget } from "./http.js";
import { CandidateBuilding, ListingFacts, compareBuildings, setExtraEvidence, streetTokens, houseNumber, roundScore, DEFAULT_RADIUS_M } from "./findListing.js";
import { detectPlaceholderEnergy } from "./energy.js";
import { PortalCircle, CircleTightening, collectCircles, selectCircles, tighteningOf, describeCircle } from "./portalCircles.js";
import { annotateBayes, annotateAbsolute, ev, scoringNote, type RankBy, type Scope } from "./bayes.js";
import { matchCrossPortal, CrossPortalResult, PortalListing, MergedClues, sameStreet, addressOf } from "./crossPortal.js";
import { distanceM } from "./geo.js";
import { inspectMetadata, applyCommunityFee } from "./portalMetadata.js";
import { extractPlaces, applySpatial, shadowedByAmenity, coreName, NamedPlace, SpatialMap } from "./spatialLikelihood.js";
import { parseViewCues, hasViewCues, applyVisual, MAX_VIEW_CANDIDATES, VIEW_REQUESTS } from "./visualMatch.js";
import { parsePoiText, PoiConstraint, resolvePoi, splitPlaceName } from "./poi.js";
import { floorClues } from "./textClues.js";
import { mergeAddresses } from "./addresses.js";

/** Candidates kept while the extra signals re-rank them (the caller's `top` is applied afterwards). */
export const WIDE_TOP = 30;

export interface Prepared {
  facts: ListingFacts;
  places: NamedPlace[];
  crossPortal?: CrossPortalResult;
  mergedClues?: MergedClues;
  circleTightening?: CircleTightening;
  communityFeeEur?: number;
  floorClues?: ReturnType<typeof floorClues>;
  reserve: number; // subrequests the core search must leave for the steps below
  rerank: boolean;
  warnings: string[];
}

export function targetListing(f: ListingFacts): PortalListing {
  const meta = inspectMetadata(f.portalMetadata).listing;
  const clean = Object.fromEntries(Object.entries({
    url: meta.url, portal: meta.portal, street: f.street, priceEur: f.priceEur ?? meta.priceEur, areaM2: f.areaType === "useful" ? undefined : f.areaM2 ?? meta.areaM2,
    usableM2: f.usableM2 ?? (f.areaType === "useful" ? f.areaM2 : undefined), rooms: f.rooms ?? meta.rooms, bathrooms: f.bathrooms ?? meta.bathrooms,
    floor: f.floor ?? meta.floor, agency: f.agencyName ?? meta.agency, photoHashes: f.photoHashes, photoUrls: meta.photoUrls,
    yearBuilt: f.yearBuilt, energyLetter: f.energyLetter, energyKwhM2: f.energyKwhM2, co2KgM2: f.co2KgM2, postalCode: f.postalCode,
  }).filter(([, v]) => v !== undefined));
  return clean as PortalListing;
}

/**
 * The pin, the caller's portal circles and the circles of confident duplicates -> one search region. The smallest active circle
 * becomes lat / lon / radiusM (the intersection lies inside it); `circleTightening` on the facts carries every circle that applies,
 * so the radius search can test each parcel against all of them. Pure.
 */
export function applyCircles(f: ListingFacts, duplicates: PortalCircle[], warnings: string[]): ListingFacts {
  if (!f.portalCircles?.length && !duplicates.length) return f;
  const pin = f.lat !== undefined && f.lon !== undefined ? { lat: f.lat, lon: f.lon, radiusM: f.radiusM ?? DEFAULT_RADIUS_M } : undefined;
  const { circles, warnings: w } = collectCircles({ pin, circles: f.portalCircles, duplicates, defaultRadiusM: DEFAULT_RADIUS_M });
  warnings.push(...w);
  if (!circles.length) return f;
  const sel = selectCircles(circles);
  const t = tighteningOf(circles, sel);
  if (sel.dropped.length) warnings.push(`Portal circles not used (${sel.dropped.map((c) => `${describeCircle(c)}: ${c.reason.replace(/_/g, " ")}`).join("; ")}).`);
  if (sel.fallbackReason === "no_overlap") warnings.push("No two portal circles overlap: only the smallest circle was searched.");
  // a pin kind describes the caller's pin: it no longer holds once the search centre moved
  const moved = pin && distanceM(pin.lat, pin.lon, t.effectiveCenter.lat, t.effectiveCenter.lon) > 1;
  return {
    ...f, lat: t.effectiveCenter.lat, lon: t.effectiveCenter.lon, radiusM: t.effectiveRadiusM, portalCircles: circles, circleTightening: t,
    ...(moved ? { pinKind: undefined } : {}),
  };
}

const plausibleYear = (y: unknown): y is number => typeof y === "number" && Number.isInteger(y) && y >= 1700 && y <= new Date().getFullYear() + 5;

/** Facts the target lacks that confident duplicates show, filled into the facts the search scores (never overwriting a given value). Pure. */
export function applyMergedClues(f: ListingFacts, m: MergedClues | undefined): ListingFacts {
  const fill = m?.filled;
  if (!fill) return f;
  const out: ListingFacts = { ...f };
  if (out.yearBuilt === undefined && plausibleYear(fill.yearBuilt)) out.yearBuilt = fill.yearBuilt;
  if (typeof fill.areaM2 === "number" && fill.areaM2 > 0) {
    // built area: when the caller's single figure was a useful area it stays as the usable one
    if (out.areaType === "useful" && out.areaM2 !== undefined) Object.assign(out, { usableM2: out.usableM2 ?? out.areaM2, areaM2: fill.areaM2, areaType: "built" });
    else if (out.areaM2 === undefined) Object.assign(out, { areaM2: fill.areaM2, areaType: "built" });
  }
  if (out.usableM2 === undefined && typeof fill.usableM2 === "number" && fill.usableM2 > 0 && !(out.areaType === "useful" && out.areaM2 !== undefined)) out.usableM2 = fill.usableM2;
  if (out.energyLetter === undefined && typeof fill.energyLetter === "string" && /^[A-G]$/i.test(fill.energyLetter.trim())) out.energyLetter = fill.energyLetter.trim().toUpperCase();
  // a duplicate's placeholder energy figures (999 / 99 …) are no more real than the target's own
  const kwh = out.energyKwhM2 ?? fill.energyKwhM2, co2 = out.co2KgM2 ?? fill.co2KgM2;
  const fake = detectPlaceholderEnergy(kwh, co2);
  if (out.energyKwhM2 === undefined && typeof fill.energyKwhM2 === "number" && fake?.energy_kwh_m2 === undefined) out.energyKwhM2 = fill.energyKwhM2;
  if (out.co2KgM2 === undefined && typeof fill.co2KgM2 === "number" && fake?.co2_kg_m2 === undefined) out.co2KgM2 = fill.co2KgM2;
  if (out.floor === undefined && fill.floor) out.floor = fill.floor;
  if (out.rooms === undefined && typeof fill.rooms === "number") out.rooms = fill.rooms;
  if (out.bathrooms === undefined && typeof fill.bathrooms === "number") out.bathrooms = fill.bathrooms;
  return out;
}

export async function prepare(f: ListingFacts, budget: Budget): Promise<Prepared> {
  const warnings: string[] = [];
  const meta = inspectMetadata(f.portalMetadata);
  let facts: ListingFacts = { ...f, communityFeeEur: f.communityFeeEur ?? meta.communityFeeEur };
  let crossPortal: CrossPortalResult | undefined;
  if (f.crossPortalListings?.length) {
    // matched once, BEFORE the search: its duplicates' circles and complementary clues feed the radius search and the scoring
    crossPortal = await matchCrossPortal(targetListing(f), f.crossPortalListings, { budget, fetchMetadata: f.fetchListingPages, fetchPhotos: f.fetchListingPages, keepFree: 30 });
    warnings.push(...crossPortal.warnings);
    facts = applyMergedClues(facts, crossPortal.mergedClues);
    const c = crossPortal.mergedClues?.conflicts ?? [];
    if (c.length) warnings.push(`Cross-portal clues disagree (${[...new Set(c.map((x) => x.field))].join(", ")}): the target's / most probable duplicate's value was kept — see mergedCrossPortalClues.conflicts.`);
  }
  facts = applyCircles(facts, crossPortal?.circleTightening?.inputCircles ?? [], warnings);
  if (crossPortal) {
    const leak = crossPortal.leakedAddress;
    const located = f.certNumber || f.street || (facts.lat !== undefined && facts.lon !== undefined) || f.energyKwhM2 !== undefined || f.co2KgM2 !== undefined;
    if (!located && leak?.street) {
      facts = { ...facts, street: leak.street, postalCode: f.postalCode ?? leak.postalCode };
      warnings.push(`No location was given: searching "${leak.street}", taken from a high-confidence duplicate on ${leak.portal ?? "another site"}.`);
    }
  }
  const places = extractPlaces(f.description);
  const clues = floorClues(f.floor, f.description);
  if (clues?.conflict)
    warnings.push(`Floor conflict: floor="${f.floor}" was given, but the description says floor ${clues.description}. Both are treated as possible (see floorClues) — verify with the seller.`);
  const cues = parseViewCues(f.description, f.orientation);
  const imageryCalls = (process.env.MAPILLARY_ACCESS_TOKEN ? MAX_VIEW_CANDIDATES : 0) + (process.env.GOOGLE_MAPS_API_KEY ? MAX_VIEW_CANDIDATES : 0);
  const reserve = Math.min(10, (places.length ? 4 : 0) + (hasViewCues(cues) ? MAX_VIEW_CANDIDATES * VIEW_REQUESTS : 0) + imageryCalls);
  const rerank = !!(crossPortal?.addressClues.length || places.length || hasViewCues(cues) || facts.communityFeeEur !== undefined);
  return { facts, places, crossPortal, mergedClues: crossPortal?.mergedClues, circleTightening: facts.circleTightening, communityFeeEur: facts.communityFeeEur, reserve, rerank, warnings, floorClues: clues };
}

const candidateStreet = (b: CandidateBuilding) => (b.address ?? b.addressPoint?.street)?.replace(/[\s,]+\d+\s*[A-Za-z]?\s*$/, "");

/** Score candidates against addresses revealed by duplicates (mutates). High-confidence leak counts fully, others weakly. */
export function applyAddressClues(cands: CandidateBuilding[], cp: CrossPortalResult, portalPage?: PortalListing) {
  const page = portalPage ? addressOf(portalPage) : undefined;
  const leak = cp.leakedAddress ?? (cp.addressClues.filter((c) => c.level === "medium")[0]);
  const clue = leak ?? page;
  if (!clue?.street || !streetTokens(clue.street).length) return;
  const strong = !!cp.leakedAddress;
  const where = `${clue.address} (${clue.portal ?? "duplicate listing"})`;
  for (const b of cands) {
    const s = candidateStreet(b);
    if (!s || !sameStreet(clue.street, s)) continue;
    const num = b.number !== "?" ? b.number : b.matches[0] ? houseNumber(b.matches[0].cert) : "?";
    let pts: number, lr: number, why: string;
    if (clue.number && num.replace(/\D/g, "") === clue.number.replace(/\D/g, "")) [pts, lr, why] = [strong ? 40 : 12, strong ? 30 : 4, `address matches ${where}`];
    else if (clue.number && num !== "?") [pts, lr, why] = [strong ? -8 : 0, strong ? 0.5 : 0.9, `same street as ${where} but another number`];
    else [pts, lr, why] = [strong ? 8 : 3, strong ? 3 : 1.4, `street matches ${where}`];
    b.bestScore += pts;
    b.score = b.bestScore;
    b.reasons = [...new Set([...(b.reasons ?? []), why])];
    setExtraEvidence(b, ev("cross-portal address", lr));
  }
}

export interface Extras {
  mergedCrossPortalClues?: Pick<MergedClues, "filled" | "provenance" | "conflicts">;
  circleTightening?: CircleTightening;
  crossPortal?: Pick<CrossPortalResult, "leakedAddress" | "addressClues" | "matches">;
  communityFee?: ReturnType<typeof applyCommunityFee>;
  spatialMap?: SpatialMap;
  visual?: Awaited<ReturnType<typeof applyVisual>>;
}

/** Constraints the walking-time step should NOT score: "Parc de X" must not be read as the metro stop "X". */
export function poiSkipList(description: string | undefined, places: NamedPlace[]): PoiConstraint[] {
  return parsePoiText(description).filter((c) => shadowedByAmenity(c, places));
}

/** Round every score of the candidates (mutates). */
export function roundScores(cands: CandidateBuilding[]) {
  for (const b of cands) {
    b.bestScore = roundScore(b.bestScore);
    if (b.score !== undefined) b.score = b.bestScore;
    for (const m of b.matches) m.score = roundScore(m.score);
  }
}

/** Two or more buildings sharing the top score: say so instead of letting the list order suggest a winner. Pure. */
export function describeTie(cands: CandidateBuilding[]) {
  const top = cands.filter((b) => b.bestScore === cands[0]?.bestScore);
  if (top.length < 2) return undefined;
  const list = top.slice(0, 6).map((b) => ({ address: b.address ?? b.number, parcelRef: b.parcelRef }));
  return {
    count: top.length,
    score: top[0].bestScore,
    candidates: list,
    note: `TIE: ${top.length} buildings share the top score ${top[0].bestScore} (${list.map((x) => x.address).join(", ")}${top.length > list.length ? ", …" : ""}). The available evidence does not separate them; their order (closeness of kWh/CO₂ figures, distance, house number) is not evidence that the first one is right.`,
  };
}

/**
 * How many buildings the truth could be among, for annotateAbsolute. Radius mode: the parcels left after the pre-filter, and
 * those of them never examined that are not in the returned list anyway. Other modes: the buildings the search matched. Pure.
 */
export function scopeOf(r: { candidates: CandidateBuilding[]; coverage?: unknown; buildingsMatched?: unknown }, newBuild?: boolean): Scope {
  const cov = r.coverage as { filtered?: number; unexamined?: number } | undefined;
  if (cov && typeof cov.filtered === "number") {
    const returnedUnexamined = r.candidates.filter((b) => (b.cadastre as { examined?: boolean } | undefined)?.examined === false).length;
    return { inScope: cov.filtered, unexamined: Math.max(0, (cov.unexamined ?? 0) - returnedUnexamined), newBuild };
  }
  return { inScope: Math.max(r.candidates.length, typeof r.buildingsMatched === "number" ? r.buildingsMatched : 0), unexamined: 0, newBuild };
}

export async function finish<R extends { candidates: CandidateBuilding[]; warnings: string[]; subrequestsUsed: number; enrichment?: { poiConstraints: PoiConstraint[] } }>(
  r: R, p: Prepared, budget: Budget, top: number, opts: { certNumber?: boolean; enrich?: boolean; rankBy?: RankBy },
) {
  const f = p.facts;
  const extra: Extras = {};
  r.warnings.push(...p.warnings);
  if (p.crossPortal) {
    applyAddressClues(r.candidates, p.crossPortal, f.portalMetadata ? inspectMetadata(f.portalMetadata).listing : undefined);
    const { matches, leakedAddress, addressClues } = p.crossPortal;
    extra.crossPortal = { matches: matches.slice(0, 10), leakedAddress, addressClues };
    const l = leakedAddress;
    if (l?.number && !r.candidates.some((b) => candidateStreet(b) && sameStreet(l.street!, candidateStreet(b)!) && b.number.replace(/\D/g, "") === l.number!.replace(/\D/g, "")))
      r.warnings.push(`A duplicate listing gives ${l.address}, which is not among the candidates — try find_listing_building with street="${l.street}", number_from=${l.number.replace(/\D/g, "")}, number_to=${l.number.replace(/\D/g, "")}.`);
  } else if (f.portalMetadata) {
    applyAddressClues(r.candidates, { matches: [], addressClues: [], warnings: [] }, inspectMetadata(f.portalMetadata).listing);
  }
  if (p.mergedClues && (Object.keys(p.mergedClues.filled).length || p.mergedClues.conflicts.length)) {
    const { filled, provenance, conflicts } = p.mergedClues;
    extra.mergedCrossPortalClues = { filled, provenance, conflicts };
  }
  if (p.circleTightening && !(r as { circleTightening?: unknown }).circleTightening) extra.circleTightening = p.circleTightening;
  if (p.communityFeeEur !== undefined) extra.communityFee = applyCommunityFee(r.candidates, p.communityFeeEur, f.hasElevator, r.warnings);
  r.candidates.sort(compareBuildings);
  if (opts.enrich !== false) {
    const scored = (r.enrichment?.poiConstraints ?? []).flatMap((c) => splitPlaceName(c.name).map((name) => ({ ...c, name }))).filter((c) => resolvePoi(c.name).length).map((c) => c.name);
    const cueReserve = hasViewCues(parseViewCues(f.description, f.orientation)) ? MAX_VIEW_CANDIDATES * VIEW_REQUESTS : 0;
    const map = await applySpatial(r.candidates, p.places, budget, r.warnings, scored, cueReserve);
    if (map) {
      extra.spatialMap = map;
      const found = new Set(map.anchors.map((a) => coreName(a.name)));
      r.warnings = r.warnings.filter((w) => !/^Could not place /.test(w) || !(r.enrichment?.poiConstraints ?? []).every((c) => resolvePoi(c.name).length || found.has(coreName(c.name))));
    }
    r.candidates.sort(compareBuildings);
    const visual = await applyVisual(r.candidates.slice(0, Math.max(top, MAX_VIEW_CANDIDATES)), parseViewCues(f.description, f.orientation), f.floor, budget, r.warnings);
    if (visual.candidatesElevationChecked || hasViewCues(visual.cues)) extra.visual = visual;
  }
  // Every step above adds points: round once they are all in, before ties are judged on the figures.
  roundScores(r.candidates);
  r.candidates.sort(compareBuildings);
  const byEvidence = opts.rankBy === "logodds";
  // Evidence ranking has to order the whole list before it is cut to `top`.
  if (byEvidence) annotateBayes(r.candidates, { certNumber: opts.certNumber, rankBy: "logodds" });
  const tie = byEvidence ? undefined : describeTie(r.candidates);
  r.candidates = r.candidates.slice(0, top);
  for (const b of r.candidates) {
    b.addresses = mergeAddresses([b.address], b.cadastreAddresses, b.icaenAddresses);
    if (p.floorClues?.conflict && b.confidenceWhy && !b.confidenceWhy.includes("floor conflict")) b.confidenceWhy += "; floor conflict between the floor parameter and the description";
  }
  annotateBayes(r.candidates, { certNumber: opts.certNumber, rankBy: opts.rankBy });
  const calibration = annotateAbsolute(r.candidates, scopeOf(r, f.newBuild), { rankBy: opts.rankBy });
  r.subrequestsUsed = budget.used;
  const coverage = (r as { coverage?: Parameters<typeof scoringNote>[0] }).coverage;
  return Object.assign(r, extra, {
    ...(p.floorClues ? { floorClues: p.floorClues } : {}),
    ...(tie ? { tie } : {}),
    calibration,
    scoringNote: tie ? `${scoringNote(coverage)} ${tie.note}` : scoringNote(coverage),
    ...(byEvidence ? { rankedBy: "logodds", rankedByNote: "RANK_BY=logodds: candidates are ordered by logOdds (Σ ln LR of the evidence) and relativeShare is its softmax; `score` is reported but does not decide the order." } : {}),
  });
}
