// Compact rendering of a find_listing_building result for callers that pay per token (a daily digest calling it many times).
// Nothing is re-computed: explanatory texts that are identical on every call and per-candidate diagnostics are left out, and
// the JSON is not indented. `verbosity: "full"` (the default) returns everything as before.
import type { CandidateBuilding, CandidateCert } from "./findListing.js";

/** Top-level keys that only explain the format (the same text on every call) or echo the input. */
export const EXPLANATORY_KEYS = [
  "note", "scoringNote", "coverageMeaning", "parcelsRoughFilteredMeaning", "radiusRule", "anomaliesMeaning", "rankedByNote",
  "query", "subrequestBudget", "parcelsExamined", "parcelsRoughFiltered", "streetNamesMatched", "postcodesOnStreet",
] as const;

const compactCert = (m: CandidateCert) => {
  const c = m.cert;
  return Object.fromEntries(Object.entries({
    id: c.id, floor: c.floor, door: c.door, areaM2: c.areaM2, unitBuiltM2: m.unitBuiltM2, yearBuilt: c.yearBuilt, letter: c.energyLetter,
    kwhM2: c.energyKwhM2, co2KgM2: c.co2KgM2, registeredAt: c.registeredAt, score: m.score,
  }).filter(([, v]) => v !== undefined));
};

/** What a caller needs to act on a candidate: where, how sure, why, and the photo to check it against. Pure. */
export function compactCandidate(b: CandidateBuilding): Record<string, unknown> {
  const cad = b.cadastre as Record<string, unknown> | undefined;
  const out: Record<string, unknown> = {
    address: b.address ?? (b.number !== "?" ? b.number : undefined),
    addresses: b.addresses && b.addresses.length > 1 ? b.addresses : undefined,
    parcelRef: b.parcelRef,
    score: b.bestScore,
    confidence: b.confidence,
    confidenceWhy: b.confidenceWhy,
    relativeShare: b.relativeShare,
    absoluteShare: b.absoluteShare,
    distanceM: b.distanceM,
    reasons: b.reasons,
    yearFlags: b.yearFlags,
    cadastre: cad ? Object.fromEntries(Object.entries({ year: cad.year, floors: cad.residentialFloors, flatsOnFloorM2: cad.claimedFloorFlatsM2, undivided: cad.undivided, examined: cad.examined }).filter(([, v]) => v !== undefined && !(Array.isArray(v) && !v.length))) : undefined,
    certificate: b.matches[0] ? compactCert(b.matches[0]) : undefined,
    touristFlats: b.touristFlats?.count ? b.touristFlats.count : undefined,
    facadePhoto: b.facadePhoto,
  };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined));
}

/** The circle metadata without the echo of the input circles (the active and dropped ones say what was used). Pure. */
export function compactTightening(t: Record<string, unknown>): Record<string, unknown> {
  const { inputCircles, ...rest } = t;
  return { ...rest, inputCircleCount: Array.isArray(inputCircles) ? inputCircles.length : undefined };
}

/** The whole result without the explanatory texts, with slim candidates. Unknown keys are kept as they are. Pure. */
export function compactResult<R extends { candidates: CandidateBuilding[] }>(r: R): Record<string, unknown> {
  const drop = new Set<string>(EXPLANATORY_KEYS);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(r as Record<string, unknown>)) {
    if (drop.has(k) || v === undefined) continue;
    if (k === "candidates") out[k] = r.candidates.map(compactCandidate);
    else if (k === "circleTightening" && v && typeof v === "object") out[k] = compactTightening(v as Record<string, unknown>);
    else if (k === "anomalies" && Array.isArray(v)) out[k] = (v as Record<string, unknown>[]).map(({ cadastreLink, use, ...a }) => a);
    else if (k === "enrichment" || k === "spatialMap" || k === "visual" || k === "crossPortal") {
      // these blocks are only worth their size when they found something: keep leaked addresses, drop the rest
      if (k === "crossPortal" && (v as { leakedAddress?: unknown }).leakedAddress) out[k] = { leakedAddress: (v as { leakedAddress: unknown }).leakedAddress };
    } else if (k === "warnings" && Array.isArray(v) && !v.length) continue;
    else out[k] = v;
  }
  return out;
}

export type Verbosity = "full" | "compact";
/** The text of a tool answer: indented and complete, or one line and slim. Pure. */
export const renderResult = <R extends { candidates: CandidateBuilding[] }>(r: R, verbosity: Verbosity = "full") =>
  verbosity === "compact" ? JSON.stringify(compactResult(r)) : JSON.stringify(r, null, 2);
