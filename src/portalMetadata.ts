// Portal metadata and map-pin quality.
//  - Pin quality: portals often snap a hidden address to a street / neighbourhood centre or round the coordinates.
//  - Community fee (gastos de comunidad, €/month): a soft signal for elevator / porter / shared services.
import { Budget } from "./http.js";
import { distanceM, distToBBox, BBox } from "./geo.js";
import { CandidateBuilding, setExtraEvidence } from "./findListing.js";
import { ev } from "./bayes.js";
import { elevatorLikelihood } from "./openData.js";
import { nominatim, inBarcelona } from "./spatialLikelihood.js";
import { fromJsonLd, num, PortalListing } from "./crossPortal.js";

export interface PortalMetadata {
  portal?: string;
  listingUrl?: string;
  showAddress?: boolean;
  neighborhood?: string;
  jsonLd?: unknown;
  rawMeta?: Record<string, unknown>;
  communityFeeEur?: number;
}

/** Fields the page data reveals (JSON-LD first, then common raw keys). Pure. */
export function inspectMetadata(m?: PortalMetadata): { listing: PortalListing; communityFeeEur?: number; showAddress?: boolean; neighborhood?: string } {
  if (!m) return { listing: {} };
  let ld = m.jsonLd;
  if (typeof ld === "string") {
    try { ld = JSON.parse(ld); } catch { ld = undefined; }
  }
  const listing = fromJsonLd(ld);
  const raw = Object.fromEntries(Object.entries(m.rawMeta ?? {}).map(([k, v]) => [k.toLowerCase().replace(/[^a-z]/g, ""), v]));
  const pick = (...keys: string[]) => keys.map((k) => raw[k]).find((v) => v !== undefined && v !== "");
  const show = m.showAddress ?? (pick("showaddress") === undefined ? undefined : !/^(false|0|no)$/i.test(String(pick("showaddress"))));
  const street = pick("street", "streetname", "address", "streetaddress");
  if (!listing.address && typeof street === "string" && show !== false) listing.address = street;
  const nb = m.neighborhood ?? pick("neighborhood", "neighbourhood", "barrio", "barri");
  listing.url = m.listingUrl;
  listing.portal = m.portal;
  return {
    listing,
    communityFeeEur: m.communityFeeEur ?? num(pick("communityfee", "communityfeeeur", "communitycosts", "gastoscomunidad", "gastosdecomunidad", "despesescomunitat")),
    showAddress: show,
    neighborhood: typeof nb === "string" ? nb : undefined,
  };
}

// ---------- pin quality ----------
/** Habitaclia writes a moved pin with the full float (11+ decimals); a pin it leaves at the address has 6–7. */
export const JITTER_DECIMALS = 11;
/**
 * How a portal placed its pin, from what the page shows. Habitaclia: a long coordinate is a moved pin, a short one sits at the
 * address. Idealista and Fotocasa: at the address when the page shows the address (Fotocasa: coordinate accuracy 1).
 * Anything else is unknown. Pure.
 */
export function pinKindFor(portal: string | undefined, lat: number, lon: number, showAddress?: boolean): "exact" | "jittered" | undefined {
  const p = portal?.toLowerCase() ?? "";
  if (p.includes("habitaclia")) return Math.max(decimals(lat), decimals(lon)) >= JITTER_DECIMALS ? "jittered" : "exact";
  if ((p.includes("idealista") || p.includes("fotocasa")) && showAddress === true) return "exact";
  return undefined;
}

export type PinQualityKind = "exact" | "approximate" | "street_centroid" | "low_precision";
export interface PinQuality { quality: PinQualityKind; snappedLikely: boolean; effectiveRadiusM: number; reasons: string[] }

export const decimals = (x: number) => {
  const s = String(x);
  if (/e-/i.test(s)) return 8;
  return s.split(".")[1]?.length ?? 0;
};

const RANK: Record<PinQualityKind, number> = { exact: 0, approximate: 1, street_centroid: 2, low_precision: 3 };
export const FACADE_MAX_M = 12;

export interface PinSignals {
  lat: number;
  lon: number;
  showAddress?: boolean;
  streetPoints?: { lat: number; lon: number }[]; // geocoder points of the named street
  neighborhoodPoints?: { lat: number; lon: number }[];
  buildings?: BBox[]; // footprint envelopes around the pin
}

/** Classify the pin and the radius it deserves (≤ 300 m; never smaller than the current one). Pure. */
export function assessPin(s: PinSignals, baseRadiusM: number): PinQuality {
  let quality: PinQualityKind = "exact";
  let want = baseRadiusM;
  let snapped = false;
  const reasons: string[] = [];
  const hit = (q: PinQualityKind, radius: number, why: string, isSnap = true) => {
    if (RANK[q] > RANK[quality]) quality = q;
    want = Math.max(want, radius);
    snapped ||= isSnap;
    reasons.push(why);
  };
  const d = Math.max(decimals(s.lat), decimals(s.lon));
  // Rounding alone only widens inside Barcelona city, where the 250–300 m figures make sense; elsewhere it is just reported.
  if (d <= 3) hit("low_precision", inBarcelona(s.lat, s.lon) ? (d <= 2 ? 300 : 250) : baseRadiusM, `coordinates have only ${d} decimals (±${d <= 2 ? "500+" : "55–110"} m)`);
  if (s.showAddress === false) hit("approximate", 250, "portal marks the address as hidden (showAddress=false), so the pin is approximate by design", false);
  if (s.streetPoints?.some((p) => distanceM(s.lat, s.lon, p.lat, p.lon) <= 15)) hit("street_centroid", 300, "pin sits on the geocoder's point for the whole street");
  if (s.neighborhoodPoints?.some((p) => distanceM(s.lat, s.lon, p.lat, p.lon) <= 40)) hit("approximate", 300, "pin sits on the neighbourhood centre");
  if (s.buildings?.length) {
    const near = Math.min(...s.buildings.map((b) => distToBBox(s.lat, s.lon, b)));
    if (near > FACADE_MAX_M) hit("approximate", 250, `pin is ${Math.round(near)} m from the nearest building (street / open space)`);
  }
  return { quality, snappedLikely: snapped, effectiveRadiusM: Math.min(300, Math.round(want)), reasons };
}

/** Geocoder look-ups for the centroid checks (≤ 2 requests, best effort). */
export async function centroidPoints(f: { lat: number; lon: number; street?: string; neighborhood?: string }, budget: Budget) {
  const out: Pick<PinSignals, "streetPoints" | "neighborhoodPoints"> = {};
  if (!inBarcelona(f.lat, f.lon)) return out;
  try {
    if (f.street) out.streetPoints = await nominatim(`${f.street}, Barcelona`, budget, 5);
    if (f.neighborhood) out.neighborhoodPoints = await nominatim(`${f.neighborhood}, Barcelona`, budget, 1);
  } catch {
    /* geocoder unavailable: the other signals still apply */
  }
  return out;
}

// ---------- community fee ----------
export type LiftHint = "no_elevator" | "neutral" | "elevator" | "services";

/** Barcelona monthly-fee calibration; thresholds move with the number of dwellings sharing the cost. */
export function communityFeeHint(eur: number, dwellings?: number): LiftHint {
  const k = dwellings === undefined ? 1 : dwellings <= 8 ? 1.25 : dwellings >= 40 ? 0.9 : 1;
  if (eur <= 35) return "no_elevator";
  if (eur >= 110 * k) return "services";
  if (eur >= 80 * k) return "elevator";
  return "neutral";
}

/** Likelihood ratio of the fee given a building's elevator likelihood. 1 = no information. Pure. */
export function communityFeeLr(eur: number, floors: string[] | undefined, dwellings?: number): { lr: number; hint: LiftHint; why?: string } {
  const hint = communityFeeHint(eur, dwellings);
  const lift = elevatorLikelihood(floors);
  if (hint === "neutral" || lift === "unknown" || lift === "possible") return { lr: 1, hint };
  const likely = lift === "likely";
  let lr = hint === "no_elevator" ? (likely ? 0.6 : 1.5) : likely ? 1.35 : 0.6;
  // porter / pool level fees need many owners to share them
  if (hint === "services" && dwellings !== undefined) lr *= dwellings >= 20 ? 1.15 : dwellings < 10 ? 0.85 : 1;
  const what = hint === "no_elevator" ? "walk-up" : hint === "elevator" ? "lift" : "lift / porter / shared services";
  return {
    lr: Math.round(lr * 100) / 100, hint,
    why: `community fee €${eur}/month suggests ${what}; this building ${likely ? "probably has" : "probably lacks"} an elevator${dwellings ? ` (${dwellings} dwellings)` : ""}`,
  };
}

export function applyCommunityFee(cands: CandidateBuilding[], eur: number, hasElevator: boolean | undefined, warnings: string[]) {
  const hint = communityFeeHint(eur);
  if (hasElevator !== undefined && ((hasElevator && hint === "no_elevator") || (!hasElevator && (hint === "elevator" || hint === "services"))))
    warnings.push(`Community fee €${eur}/month is unusual for a building ${hasElevator ? "with" : "without"} an elevator — check both figures.`);
  let used = 0;
  for (const b of cands) {
    const c = b.cadastre as { residentialFloors?: string[]; dwellings?: number; residentialFlats?: number } | undefined;
    if (!c?.residentialFloors?.length) continue;
    const r = communityFeeLr(eur, c.residentialFloors, c.dwellings ?? c.residentialFlats);
    used++;
    if (r.lr === 1) continue;
    // with an explicit elevator claim the fee only corroborates: half the weight, so the fact is not counted twice
    const lr = hasElevator === undefined ? r.lr : Math.round(Math.sqrt(r.lr) * 100) / 100;
    const pts = Math.round(Math.log(lr) * 6);
    b.bestScore += pts;
    b.score = b.bestScore;
    if (r.why) b.reasons = [...new Set([...(b.reasons ?? []), r.why])];
    setExtraEvidence(b, ev("community fee vs building type", lr));
  }
  return { communityFeeEur: eur, hint, candidatesAssessed: used, ...(used ? {} : { note: "no Cadastre floor counts for these candidates (street mode) — fee not scored" }) };
}
