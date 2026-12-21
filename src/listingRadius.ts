// Radius mode of find_listing_building: the portal shows an approximate pin but hides the house number.
//
// Pipeline (all outbound requests are charged to one Budget, hard cap 45 < Cloudflare's 50):
//  1. ICAEN certificates inside the circle (numeric latitud/longitud bbox + exact distance filter): 1–2 requests.
//  2. Cadastre INSPIRE WFS bu:Building by bbox (1–4 tiles): every parcel in the circle with year, dwellings,
//     units, gross area — the "cheap bulk call". Parcels that cannot match (year > 5 off, fewer dwellings than the
//     claimed floor needs) are dropped before any per-parcel call.
//  3. Consulta_DNPRC for the shortlisted parcels (≤ 30, 1 request each; returns every unit with floor, use, m², year):
//     does the claimed floor exist? what are the residential flats on it (garages/storage/basements excluded)?
//     Only if a parcel's list lacks use/area do the top-5 candidates get capped per-unit fallback reads.
//  4. Score, dedupe by 14-char parcel ref (merging ICAEN + Cadastre reasons), attach confidence, rank.
import { Budget, BudgetExceededError, SUBREQUEST_CAP, mapLimit, CADASTRE_CONCURRENCY } from "./http.js";
import { certsInRadius } from "./icaen.js";
import { peek, seed, bundleGet, bundlePut } from "./cache.js";
import {
  fetchBuildings, fetchVacantPlots, ParcelFeature, queryRef, buildingFromRef, CadastreUnit, isResidentialFlat, isBasementFloor,
  facadePhotoUrl, sedeUrl, unitListKey,
} from "./cadastre.js";
import { ev, LR_TABLE } from "./bayes.js";
import { getPreIndex } from "./preindex.js";
import { cadastreAddressesOf, mergeAddresses } from "./addresses.js";
import { bboxAround, tileBBox, distanceM, distToBBox, type BBox } from "./geo.js";
import {
  ListingFacts, CandidateBuilding, CandidateCert, Signals, rank, scoreCert, confidenceFor, yearPoints, floorCode, usableArea, builtArea,
  numberAllowed, streetTokens, deaccent, buildWhere, houseNumber, DEFAULT_RADIUS_M, MAX_RADIUS_M,
  computeRarity, rarityScope, applyRarity, capSharedExactPair, roundScore, computeTf, tfScale, TF_ADJUST, energyDeviation, ignoreUnmatchedEnergy, setExtraEvidence, unitM2Signal, UNIT_M2_POINTS,
} from "./findListing.js";
import { resolveAnchors, withinAnchors } from "./searchNarrowing.js";
import { findBarri, metresOutside, barrisLoaded, insideBarcelona, type Barri } from "./barris.js";
import { queryParcelsSummary } from "./parcelsSummary.js";
import { fetchAddresses, type AddressPoint } from "./cadastreAddress.js";
import { namesStreet } from "./streetMention.js";
import { newOrRehab } from "./textClues.js";
import { PortalCircle, insideAllCircles, fallBackToSmallest, describeCircle } from "./portalCircles.js";
import { assessPin, centroidPoints, inspectMetadata, PinQuality, PinQualityKind, PinSignals } from "./portalMetadata.js";

/** Max parcels that get a Consulta_DNPRC call (38 + ICAEN 1 + WFS 4 + HUT 1 stays < 45); the top DETAIL_TOP of them may also get per-unit fallback reads. */
export const MAX_PARCEL_DETAIL = 38;
export const DETAIL_TOP = 5;
export const UNITS_PER_FALLBACK = 6;
const RESERVE = 2; // requests kept free after the planned work
/** Requests set aside for the empty-plot lookup of a new-build listing (one request and its retries). */
export const PLOT_HOLD = RESERVE + 1;
/** Unit-list slots kept for the closest parcels: at most NEAR_PIN_SLOTS, and at most NEAR_PIN_SHARE of them all. */
export const NEAR_PIN_M = 65;
export const NEAR_PIN_SLOTS = 14;
export const NEAR_PIN_SHARE = 0.45;
/** Requests no earlier step may spend: the tourist-flat (HUT) lookup plus its two retries. */
export const HUT_HOLD = 3;
/** Cap on unit lists analysed per call (CPU); lists already cached cost no subrequest, so repeat calls reach further. */
export const MAX_EXAMINED = 90;
/** Cap on already-examined (cached) unit lists re-scored for the merged ranking of a paginated search. */
export const MAX_RESCORED = 400;
const nearBarcelona = (lat: number, lon: number) => lat >= 41.25 && lat <= 41.55 && lon >= 1.95 && lon <= 2.35;
/** Added when the Cadastre confirms exact year_built + claimed floor + fitting flat size. */
export const EXACT_STRUCTURE_BONUS = 15;
/**
 * Bonus when Cadastre year, claimed floor and flat size all agree, graded by how far the listing's year is from the Cadastre's:
 * agencies round or misstate the year by 2–5 years, so an exact year is only a little better than a near one. Pure.
 */
export const structureBonus = (yearDiff: number) => (yearDiff === 0 ? EXACT_STRUCTURE_BONUS : yearDiff <= 2 ? 12 : yearDiff <= 5 ? 8 : 0);
/** A lone residential unit this many times the listing's area (or ≥ UNDIVIDED_MIN_M2 when no area is given) = an undivided building. */
export const UNDIVIDED_RATIO = 3;
export const UNDIVIDED_MIN_M2 = 400;
/** What an undivided building gets in place of the floor / flat-size checks it cannot take: about what a fitting building earns there. */
export const UNDIVIDED_POINTS = 15;
/** A new-build listing on a plot the Cadastre still files as land: what the plot scores before its distance to the pin counts. */
export const VACANT_PLOT_POINTS = 5;
/**
 * Taken off a candidate whose unit list was never read. The parcels most likely to be the building are read first, so an unread
 * one is rarely it, and it has had no chance to lose points for a missing floor or a wrong flat size.
 */
export const UNEXAMINED_POINTS = 10;
/** Most anomalies returned. */
export const MAX_ANOMALIES = 12;
/** Plots smaller than this are slivers / courtyards, not building sites. */
export const MIN_PLOT_M2 = 60;

export type AnomalyKind = "no_building" | "undivided" | "prefilter" | "non_residential";
/** A parcel inside the circle that the normal scoring cannot judge, so it is neither ranked on equal terms nor silently dropped. */
export interface Anomaly {
  parcelRef: string;
  kind: AnomalyKind;
  why: string;
  distanceM?: number;
  address?: string;
  year?: number;
  dwellings?: number;
  areaM2?: number;
  use?: string;
  facadePhoto: string;
  cadastreLink: string;
}
const ANOMALY_ORDER: Record<AnomalyKind, number> = { undivided: 0, prefilter: 1, non_residential: 2, no_building: 3 };
/** Order: for a new-build listing empty plots and recently built parcels first; otherwise undivided, pre-filtered, other uses; then distance. Pure. */
export function sortAnomalies(list: Anomaly[], newBuild = false): Anomaly[] {
  const rank = (a: Anomaly) => (newBuild ? (a.kind === "no_building" ? -2 : a.kind === "non_residential" ? -1 : ANOMALY_ORDER[a.kind]) : ANOMALY_ORDER[a.kind]);
  return [...list].sort((a, b) => rank(a) - rank(b) || (a.distanceM ?? 1e9) - (b.distanceM ?? 1e9) || a.parcelRef.localeCompare(b.parcelRef));
}

/** Added when a Cadastre flat on the claimed floor has the listing's built m² to within EXACT_M2_TOLERANCE. */
export const EXACT_M2_POINTS = 10;
export const EXACT_M2_TOLERANCE = 1;

/** Added when the listing text names the building's street as the flat's address. */
export const STREET_POINTS = 40;
/** Added on top when the text also gives this building's house number. */
export const HOUSE_NUMBER_POINTS = 40;

/** Exact pin on a listed street: no distance penalty up to here (real pin errors are mostly well inside it). */
export const PIN_FREE_M = 105;
/** Exact pin: distance from which the penalty stays at its full size. */
export const PIN_FAR_M = 185;
/** The same two distances for a coarse pin (no street, or a pin not judged exact), which can itself be ~100 m off. */
export const PIN_COARSE_FREE_M = 115;
export const PIN_COARSE_FAR_M = 195;
export const PIN_FAR_POINTS = 25;

/** Exact pin: added to the building at the pin, fading with distance (such pins are mostly within 15 m of the footprint centre). */
export const EXACT_PIN_POINTS = 200;
export const EXACT_PIN_SIGMA_M = 12;
/** Share of the footprint-centre distance added to the distance to the footprint itself (orders buildings whose boxes overlap). */
export const EXACT_PIN_CENTRE_SHARE = 0.15;
/**
 * How far an exact pin is from a building: the distance to its footprint box (0 inside) plus a little of the distance to its
 * centre. A big building's centre can be 40 m from a pin that stands at its door. Pure.
 */
export function exactPinDistance(lat: number, lon: number, p: { envelope?: BBox; distanceM?: number }): number | undefined {
  if (p.distanceM === undefined) return undefined;
  return p.envelope ? Math.round(distToBBox(lat, lon, p.envelope) + EXACT_PIN_CENTRE_SHARE * p.distanceM) : p.distanceM;
}
/** Exact pin: every parcel this close is read first and none is pre-filtered away (the building is almost always among them). */
export const EXACT_PIN_NEAR_M = 45;
export const exactPinPoints = (m: number) => Math.round(EXACT_PIN_POINTS * Math.exp(-(m * m) / (2 * EXACT_PIN_SIGMA_M ** 2)) * 10) / 10;

/**
 * Jittered pin (Habitaclia moves it 20–100 m, median 49 m): the building is hardly ever at the pin itself and seldom far out.
 * Taken off: up to JITTER_NEAR_POINTS inside JITTER_NEAR_M, nothing from there to JITTER_FREE_M, then up to JITTER_FAR_POINTS
 * at JITTER_FAR_M and beyond.
 */
export const JITTER_NEAR_M = 20;
export const JITTER_NEAR_POINTS = 20;
export const JITTER_FREE_M = 40;
export const JITTER_FAR_M = 140;
export const JITTER_FAR_POINTS = 40;
const smoothstep = (x: number, from: number, to: number) => { const t = Math.min(1, Math.max(0, (x - from) / (to - from))); return t * t * (3 - 2 * t); };
export function jitteredPinPoints(distanceM: number | undefined): number {
  if (distanceM === undefined) return 0;
  const pts = JITTER_FAR_POINTS * smoothstep(distanceM, JITTER_FREE_M, JITTER_FAR_M) + JITTER_NEAR_POINTS * (1 - smoothstep(distanceM, JITTER_NEAR_M * 0.5, JITTER_NEAR_M * 1.4));
  return pts ? -Math.round(pts * 10) / 10 : 0;
}

/** Added when a building's entrance on the listed street is at the pin, fading with distance. */
export const FRONTAGE_POINTS = 8;
export const FRONTAGE_SIGMA_M = 60;

/** Taken off a building clearly outside the barri the listing states (the margin allows for border streets and footprint centres). */
export const BARRI_POINTS = 15;
export const BARRI_MARGIN_M = 30;

/** Added when an ático listing's building has that attic floor; half is taken off when it has none. */
export const ATTIC_POINTS = 8;

/** Taken off for a bajo listing when the building has no residential unit on the ground floor. */
export const NO_GROUND_FLAT_POINTS = 10;

// ---------- pure helpers ----------
/** How far the map pin can be trusted: "exact" (street listed, pin looks exact), "coarse" (anything else), "none" (snapped). */
export type PinTier = "exact" | "coarse" | "none";

export function pinTierOf(pin: { quality: PinQualityKind; snappedLikely: boolean }, street: string | undefined): PinTier {
  if (pin.snappedLikely) return "none";
  return street && pin.quality === "exact" ? "exact" : "coarse";
}

/**
 * Penalty for a building far from the listing's map pin: an S-curve (smoothstep) from 0 to PIN_FAR_POINTS, flat at both ends,
 * so a metre of centroid drift at the edge of the usual pin error hardly moves the score. A coarse pin's curve starts and ends later.
 * Nearness is deliberately not rewarded: within the usual pin error, a closer building is hardly more likely than the next one.
 * Nothing when the pin looks snapped to a street / neighbourhood centre, rounded, or off any building. Pure.
 */
export function pinPenalty(distanceM: number | undefined, snappedPin = false, pinTier: PinTier = "exact"): number {
  if (snappedPin || pinTier === "none" || distanceM === undefined) return 0;
  const [from, to] = pinTier === "coarse" ? [PIN_COARSE_FREE_M, PIN_COARSE_FAR_M] : [PIN_FREE_M, PIN_FAR_M];
  const t = Math.min(1, Math.max(0, (distanceM - from) / (to - from)));
  const pts = Math.round(PIN_FAR_POINTS * t * t * (3 - 2 * t) * 10) / 10;
  return pts ? -pts : 0; // never -0
}
/**
 * Is the listing's certificate missing from this circle? True when the listing gives kWh/m² or CO₂ and not one certificate
 * agrees with both (±2 %, or under one unit of a whole-number figure: portals drop the decimals). Then another certificate's
 * difference says nothing about its building, while counting it would push every certified building below the uncertified
 * ones. Pure.
 */
export function unregisteredCertificate(f: ListingFacts, certs: { energyKwhM2?: number; co2KgM2?: number }[]): boolean {
  if ((f.energyKwhM2 === undefined && f.co2KgM2 === undefined) || !certs.length) return false;
  const near = (listed: number | undefined, cert: number | undefined) =>
    listed === undefined || (cert !== undefined && (Math.abs(cert - listed) <= 0.02 * listed || (Number.isInteger(listed) && Math.abs(cert - listed) < 1)));
  return !certs.some((c) => near(f.energyKwhM2, c.energyKwhM2) && near(f.co2KgM2, c.co2KgM2));
}

/** Per parcel, the distance from the pin to its nearest entrance on the listed street (Cadastre address points). Pure. */
export function frontageDistances(points: AddressPoint[], street: string, lat: number, lon: number): Map<string, number> {
  const toks = streetTokens(street);
  const out = new Map<string, number>();
  for (const p of points) {
    const name = deaccent(p.street ?? "").toUpperCase();
    if (!toks.length || !toks.every((t) => name.includes(t))) continue;
    const m = Math.round(distanceM(lat, lon, p.lat, p.lon));
    if (m < (out.get(p.parcelRef) ?? Infinity)) out.set(p.parcelRef, m);
  }
  return out;
}

/**
 * A pin the portal places at the address stands at the door. Neighbouring footprints are all within a few metres of it; the
 * entrance on the listed street tells them apart.
 */
export const EXACT_ENTRANCE_POINTS = 150;
export const EXACT_ENTRANCE_SIGMA_M = 8;
export const exactEntrancePoints = (m: number) => Math.round(EXACT_ENTRANCE_POINTS * Math.exp(-(m * m) / (2 * EXACT_ENTRANCE_SIGMA_M ** 2)) * 10) / 10;
export const frontagePoints = (m: number) => Math.round(FRONTAGE_POINTS * Math.exp(-(m * m) / (2 * FRONTAGE_SIGMA_M ** 2)) * 10) / 10;

export interface ParcelAnalysis {
  year?: number;
  residentialFlats: number;
  excludedUnits: number; // garages / storage / shops / basement flats not counted as flats
  usesRead: boolean;
  floors: string[]; // residential floor codes, in building order
  topFloor?: number; // highest numbered floor (ático counts as +1)
  claimedFloor?: string;
  floorExists: NonNullable<Signals["floorExists"]>;
  claimedFlatsM2: number[];
  m2OnFloor: NonNullable<Signals["m2OnFloor"]>;
  reasons: string[];
  points: number;
  /** The Cadastre lists the building as one (or two) huge residential unit(s): no horizontal division, so no floor / flat-size check. */
  undivided?: boolean;
  undividedM2?: number;
}

const FLOOR_ORDER = (c: string) => (c === "EN" ? 0.3 : c === "PR" ? 0.6 : c === "AT" ? 90 : c === "SA" ? 91 : parseInt(c, 10) || 0);

/** Does the claimed floor exist, and do flats on it have the claimed size? Pure. */
export function analyseParcel(units: CadastreUnit[], f: ListingFacts, featureYear?: number): ParcelAnalysis {
  const usesRead = units.length > 0 && units.every((u) => u.use !== undefined);
  const flats = usesRead ? units.filter(isResidentialFlat) : units.filter((u) => !isBasementFloor(u.floor));
  const codes = flats.map((u) => floorCode(u.floor)).filter((c): c is string => !!c);
  const floors = [...new Set(codes)].sort((a, b) => FLOOR_ORDER(a) - FLOOR_ORDER(b));
  const numeric = floors.filter((c) => /^\d+$/.test(c)).map(Number);
  const topFloor = numeric.length ? Math.max(...numeric) + (floors.includes("AT") ? 1 : 0) + (floors.includes("SA") ? 1 : 0) : undefined;
  const years = flats.map((u) => u.yearBuilt).filter((y): y is number => !!y);
  const mode = years.length ? [...years].sort((a, b) => years.filter((y) => y === b).length - years.filter((y) => y === a).length || a - b)[0] : undefined;
  const claimed = floorCode(f.floor);
  const reasons: string[] = [];
  let points = 0;

  // Undivided building (one owner, no horizontal division, or a rehabilitation not yet registered): the Cadastre has no flats
  // to compare with, so nothing here may count against the building. It is reported as an anomaly instead.
  const ask = builtArea(f) ?? usableArea(f);
  const flatAreas = flats.map((u) => u.areaM2 ?? 0);
  const floorLimit = ask ? ask * UNDIVIDED_RATIO : UNDIVIDED_MIN_M2;
  if (usesRead && flats.length >= 1 && flats.length <= 2 && flatAreas.every((a) => a >= floorLimit)) {
    const m2 = Math.max(...flatAreas);
    return {
      year: mode ?? featureYear, residentialFlats: flats.length, excludedUnits: units.length - flats.length, usesRead, floors, topFloor,
      claimedFloor: claimed, floorExists: "unknown", claimedFlatsM2: [], m2OnFloor: "unknown", points: UNDIVIDED_POINTS, undivided: true, undividedM2: m2,
      reasons: [`Cadastre: ${flats.length === 1 ? "one undivided unit" : "two undivided units"} of ${flatAreas.join(" / ")} m² (no horizontal division) — floor and flat size cannot be checked`],
    };
  }

  // Cadastre "sfc" is built area incl. a share of common elements: ≈ the listing's "built" m²; ≈ 1.1–1.4× useful m².
  // Both known -> built vs Cadastre directly (usable_m2 is for ICAEN); only usable known -> scale it.
  const built = builtArea(f);
  const basis = built ?? usableArea(f);
  const sizes = (code: string | undefined) =>
    code ? flats.filter((u) => floorCode(u.floor) === code).map((u) => u.areaM2).filter((x): x is number => !!x).sort((a, b) => a - b) : [];
  const fitOf = (m2: number[]) => {
    if (!basis || !m2.length) return { sig: "unknown" as const, n: 0 };
    const [fl, fh, cl, ch] = built ? [0.88, 1.12, 0.78, 1.25] : [1.08, 1.4, 1.0, 1.5];
    const r = m2.map((m) => m / basis);
    const fit = r.filter((x) => x >= fl && x <= fh).length;
    if (fit) return { sig: "fits" as const, n: fit };
    return r.some((x) => x >= cl && x <= ch) ? { sig: "close" as const, n: 0 } : { sig: "miss" as const, n: 0 };
  };
  // Listings often count the real storey, where the Cadastre starts at 1 above the entresuelo / principal (or above a ground-floor
  // home): "planta 5" of a building filed as EN, PR, 1–4 is its top floor. A floor above the Cadastre's highest number is
  // therefore looked for up to that many levels lower, and only a floor beyond that is missing.
  const lowLevels = ["0", "EN", "PR"].filter((c) => floors.includes(c)).length;
  const maxNumbered = numeric.length ? Math.max(...numeric) : undefined;
  const cadastreFloor = (code: string | undefined): string | undefined => {
    if (!code || floors.includes(code) || !/^\d+$/.test(code) || maxNumbered === undefined || Number(code) <= maxNumbered) return code;
    for (let j = 1; j <= lowLevels; j++) if (floors.includes(String(Number(code) - j))) return String(Number(code) - j);
    return code;
  };
  const existsOf = (code: string | undefined): ParcelAnalysis["floorExists"] => {
    if (!code || !floors.length) return "unknown";
    if (floors.includes(code)) return "yes";
    return /^\d+$/.test(code) && topFloor !== undefined && Number(code) > topFloor + lowLevels ? "no" : "unknown";
  };
  // The floor parameter and the description may disagree: both are possible, the one the building supports better counts.
  const order_ = { fits: 4, close: 3, unknown: 2, miss: 1 };
  const exists_ = { yes: 3, unknown: 2, no: 1 };
  const options = [{ code: claimed, label: f.floor }, ...(f.altFloor ? [{ code: floorCode(f.altFloor), label: f.altFloor }] : [])]
    .map((o) => ({ ...o, exists: existsOf(o.code), m2: sizes(cadastreFloor(o.code)), fit: fitOf(sizes(cadastreFloor(o.code))) }))
    .sort((a, b) => exists_[b.exists] - exists_[a.exists] || order_[b.fit.sig] - order_[a.fit.sig]);
  const best = options[0];
  const floorExists = best.exists;
  const claimedFlatsM2 = best.m2;
  const m2OnFloor: ParcelAnalysis["m2OnFloor"] = best.fit.sig;
  const fl = best.label;
  if (floorExists === "yes") { points += 5; reasons.push(`Cadastre: floor ${fl} exists (residential floors ${floors.join(", ")})`); }
  if (floorExists === "no") { points -= 15; reasons.push(`Cadastre: no floor ${fl} — top residential floor is ${topFloor}`); }
  const lbl = built ? "m² built" : "m² usable";
  // No floor in the listing: nothing above compares sizes, so the copied built figure is looked for on any floor.
  if (built && !claimed && flats.some((u) => u.areaM2 !== undefined && Math.abs(u.areaM2 - built) <= EXACT_M2_TOLERANCE)) {
    points += EXACT_M2_POINTS;
    reasons.push(`Cadastre: a flat here has the listed ${built} m² built (±${EXACT_M2_TOLERANCE} m², no floor in the listing)`);
  }
  // Agents often copy the built m² from the Cadastre: a flat on that floor with exactly the listed figure is far more specific than the ±12 % band.
  if (built && claimedFlatsM2.some((m) => Math.abs(m - built) <= EXACT_M2_TOLERANCE)) { points += EXACT_M2_POINTS; reasons.push(`Cadastre: a flat on floor ${fl} has the listed ${built} m² built (±${EXACT_M2_TOLERANCE} m²)`); }
  if (m2OnFloor === "fits") { points += 10; reasons.push(`Cadastre: ${best.fit.n} of ${claimedFlatsM2.length} flats on floor ${fl} fit ${basis} ${lbl} (${claimedFlatsM2.join(", ")} m²)`); }
  else if (m2OnFloor === "close") { points += 4; reasons.push(`Cadastre: flats on floor ${fl} are close to ${basis} ${lbl} (${claimedFlatsM2.join(", ")} m²)`); }
  else if (m2OnFloor === "miss") points -= 6;
  // An ático listing needs a building whose unit list has an attic floor (rare enough in the Cadastre to tell buildings apart).
  if ((claimed === "AT" || claimed === "SA") && floors.length) {
    if (floors.includes(claimed)) { points += ATTIC_POINTS; reasons.push(`Cadastre: the building has an attic floor for the listed ${f.floor}`); }
    else points -= ATTIC_POINTS / 2;
  }
  // A bajo flat needs a home on the ground floor: a building whose ground floor is only shops has none.
  if (claimed === "0" && usesRead && floors.length && !floors.includes("0")) {
    points -= NO_GROUND_FLAT_POINTS;
    reasons.push("Cadastre: no home on the ground floor of this building");
  }
  return {
    year: mode ?? featureYear,
    residentialFlats: flats.length,
    excludedUnits: units.length - flats.length,
    usesRead, floors, topFloor, claimedFloor: claimed, floorExists, claimedFlatsM2, m2OnFloor, reasons, points,
  };
}

/** The lowest numbered floor the listing may mean. */
const listedFloor = (f: ListingFacts) => {
  const nums = [f.floor, f.altFloor].map((x) => floorCode(x) ?? "").filter((c) => /^\d+$/.test(c)).map(Number);
  return nums.length ? Math.min(...nums) : undefined;
};
const areaHint = (f: ListingFacts) => builtArea(f) ?? (usableArea(f) ? usableArea(f)! * 1.08 : undefined);

export const CHEAP_BARRI_POINTS = 6;
export const CHEAP_PIN_POINTS = 6;
export const CHEAP_PIN_SIGMA_M = 90;
export const CHEAP_FLOOR_POINTS = 3;
export const CHEAP_AREA_POINTS = 3;

/**
 * Extra request-order points from data already in hand, on top of `rough` (which has the year within ±5 and a loose flat-size
 * band). Only orders the unit-list requests; it never enters a candidate's score. Pure.
 */
export function cheapPoints(f: ListingFacts, p: ParcelFeature, opts: { barri?: Barri; snappedPin?: boolean } = {}): number {
  let pts = 0;
  if (opts.barri && p.lat !== undefined && p.lon !== undefined && metresOutside(opts.barri, p.lat, p.lon) <= BARRI_MARGIN_M) pts += CHEAP_BARRI_POINTS;
  if (!opts.snappedPin && p.distanceM !== undefined) pts += CHEAP_PIN_POINTS * Math.exp(-(p.distanceM ** 2) / (2 * CHEAP_PIN_SIGMA_M ** 2));
  const n = listedFloor(f);
  if (n !== undefined && p.floorsAboveGround !== undefined && p.floorsAboveGround >= n) pts += CHEAP_FLOOR_POINTS;
  const hint = areaHint(f);
  // gross area per dwelling runs above a flat's built m² (common areas, shops): full points around 1.2×, none beyond 0.6× / 1.9×
  if (hint && p.grossAreaM2 && p.dwellings) {
    const r = p.grossAreaM2 / p.dwellings / hint;
    pts += CHEAP_AREA_POINTS * Math.max(0, 1 - Math.abs(r - 1.2) / (r < 1.2 ? 0.6 : 0.7));
  }
  return pts;
}

/** Cheap pre-filter on the bulk WFS data. Returns points for ordering, or `drop` with the reason. Pure. */
export function roughParcel(f: ListingFacts, p: ParcelFeature): { drop?: string; pts: number } {
  let pts = 0;
  // A new-build / rehabilitated listing keeps every year: the Cadastre still shows the demolished or pre-works building.
  const bypass = newOrRehab(f);
  if (f.yearBuilt && p.year && !bypass) {
    const d = Math.abs(p.year - f.yearBuilt);
    if (d > 5) return { drop: `year ${p.year} vs ${f.yearBuilt}`, pts: -99 };
    pts += d === 0 ? 8 : 7 - d; // exact year is only a modest head start over 1–5 years off
  }
  const n = listedFloor(f);
  const hint = areaHint(f);
  if (n !== undefined && n >= 2 && !bypass) {
    if (p.floorsAboveGround !== undefined) {
      // Pre-indexed BuildingPart floors (levels incl. the ground floor): floor n needs n + 1 levels; one level of slack for attics.
      if (p.floorsAboveGround < n) return { drop: `${p.floorsAboveGround} floors above ground for floor ${n}`, pts: -99 };
    } else if (p.dwellings !== undefined && p.dwellings < n - 1) {
      // Few dwellings usually means a low building — unless it is one undivided block (1 unit of 1,357 m²): that one stays.
      const undivided = p.dwellings <= 2 && !!p.grossAreaM2 && p.grossAreaM2 / Math.max(1, p.dwellings) >= (hint ? hint * UNDIVIDED_RATIO : UNDIVIDED_MIN_M2);
      if (!undivided) return { drop: `only ${p.dwellings} dwellings for floor ${n}`, pts: -99 };
    }
  }
  if (hint && p.grossAreaM2 && p.dwellings) {
    const avg = p.grossAreaM2 / p.dwellings; // includes shops/garages/common areas, so only a loose hint
    if (avg >= hint * 0.6 && avg <= hint * 1.9) pts += 3;
  }
  return { pts };
}

const streetMatches = (street: string | undefined, f: ListingFacts) => {
  if (!f.street || !street) return true;
  const hay = deaccent(street).toUpperCase();
  return streetTokens(f.street).every((t) => hay.includes(t));
};

interface Cand {
  key: string;
  parcelRef?: string;
  b?: CandidateBuilding & { _all?: CandidateCert[] }; // ICAEN-backed
  feat?: ParcelFeature;
  rough: number;
  units?: CadastreUnit[];
  detailed?: boolean;
}

export interface SearchNarrowing {
  anchors: { name: string; type: string; radiusM: number; source: string }[];
  parcelsBefore: number;
  parcelsAfter: number;
  fallback: boolean;
  unresolved?: string[];
}

const cmpDist = (a?: number, b?: number) => (a ?? 1e9) - (b ?? 1e9);

/**
 * Examination priority tier by Cadastre build year vs the listing's year_built (lower = examined first):
 *  0 within ±5 years (listings often drift 2–5 years), 1 year unknown (or no year in the listing), 2 further away.
 * Exact vs near years are ordered inside tier 0 by the rough score. A parcel from a far decade whose certificate matches
 * kWh/m² still counts as 0 — ICAEN energy figures are near-unique.
 */
export function yearTier(f: ListingFacts, year?: number, energyHit = false): number {
  if (!f.yearBuilt || !year) return 1;
  return Math.abs(year - f.yearBuilt) <= 5 || energyHit ? 0 : 2;
}
const energyHitOf = (c: { b?: CandidateBuilding & { _all?: CandidateCert[] } }) => {
  const s = (c.b?._all ?? c.b?.matches)?.[0]?.signals;
  return s?.kwh === "exact" || s?.kwh === "close";
};
/** Position of a candidate: Cadastre footprint centre, else the ICAEN pin. */
const pos = (c: { feat?: ParcelFeature; b?: CandidateBuilding }) =>
  c.feat?.lat !== undefined && c.feat?.lon !== undefined ? { lat: +c.feat.lat.toFixed(6), lon: +c.feat.lon.toFixed(6) } : c.b?.lat !== undefined ? { lat: c.b.lat, lon: c.b.lon } : {};

const candYear = (c: { feat?: ParcelFeature; b?: CandidateBuilding & { _all?: CandidateCert[] } }) =>
  c.feat?.year ?? (c.b?._all ?? c.b?.matches)?.[0]?.cert.yearBuilt;

/** Everything the stages of one radius search share. */
interface RadiusCtx {
  f: ListingFacts;
  lat: number;
  lon: number;
  radius: number;
  budget: Budget;
  warnings: string[];
  budgetHit: (what: string) => void;
  feats: Map<string, ParcelFeature>;
  cands: Map<string, Cand>;
  dead: Set<string>;
  excludeSet: Set<string>;
  anomalies: Map<string, Anomaly>;
  /** The pin looks snapped, so its distance to a building says nothing. */
  snappedPin?: boolean;
  /** Which distance-penalty curve applies to this pin. */
  pinTier?: PinTier;
  /** Parcel -> distance from the pin to its entrance on the listed street; only when the listing names one. */
  frontage?: Map<string, number>;
  /** The barri the listing states. */
  barri?: Barri;
  /** Several portal circles apply: a parcel must lie inside every one of them (the circle at lat / lon is the smallest). */
  circles?: PortalCircle[];
}
interface OutsideRadius { parcelRef: string; address?: string; distanceM: number; nearestPointM: number }

/** Stage 2b: which parcels of the map are candidates — inside the radius, residential, not ruled out by the cheap pre-filter. Mutates ctx.cands / ctx.anomalies. */
function filterParcels(ctx: RadiusCtx): { parcelsInRadius: number; roughDropped: number; outsideRadius: OutsideRadius[] } {
  const { f, lat, lon, radius, feats, cands, dead, excludeSet, anomalies } = ctx;
  let parcelsInRadius = 0;
  let roughDropped = 0;
  const bypass = newOrRehab(f);
  // Inside the radius = the reported distanceM (footprint centre; certificate point without a footprint) is <= radius.
  const outsideRadius: OutsideRadius[] = [];
  const flag = (p: ParcelFeature, kind: AnomalyKind, why: string) => {
    if (excludeSet.has(p.parcelRef) || anomalies.has(p.parcelRef)) return;
    anomalies.set(p.parcelRef, {
      parcelRef: p.parcelRef, kind, why, distanceM: p.distanceM, year: p.year, dwellings: p.dwellings, areaM2: p.grossAreaM2, use: p.use,
      facadePhoto: facadePhotoUrl(p.parcelRef), cadastreLink: sedeUrl(p.parcelRef),
    });
  };
  for (const p of [...feats.values()].sort((a, b) => a.parcelRef.localeCompare(b.parcelRef))) {
    if (!p.envelope || p.lat === undefined || p.lon === undefined) continue;
    p.distanceM = Math.round(distanceM(lat, lon, p.lat, p.lon));
    if (p.distanceM > radius) {
      const nearest = Math.round(distToBBox(lat, lon, p.envelope));
      const have = cands.get(p.parcelRef);
      if (have || (nearest <= radius && (bypass || !p.use || p.use.startsWith("1_"))))
        outsideRadius.push({ parcelRef: p.parcelRef, ...(have?.b?.address ? { address: have.b.address } : {}), distanceM: p.distanceM, nearestPointM: nearest });
      cands.delete(p.parcelRef);
      continue;
    }
    if (ctx.circles && !insideAllCircles(p.lat, p.lon, ctx.circles)) { cands.delete(p.parcelRef); continue; } // inside the smallest circle, outside another
    const atPin = f.pinKind === "exact" && exactPinDistance(lat, lon, p)! <= EXACT_PIN_NEAR_M;
    if (p.use && !p.use.startsWith("1_")) {
      // flats only: industrial / office / retail / public-service parcels are not scored — but a conversion or a building under
      // rehabilitation is filed exactly like this, so they are listed as anomalies instead of vanishing. For a new-build /
      // rehab listing they are candidates as well (and stay listed, in case they rank below the cut).
      if (bypass || atPin || !cands.has(p.parcelRef)) flag(p, "non_residential", `Cadastre use is ${p.use.replace(/^\d+_/, "")}, not residential (conversion or works in progress?)`);
      if (!bypass && !atPin) continue;
    }
    parcelsInRadius++;
    if (dead.has(p.parcelRef)) continue;
    const have = cands.get(p.parcelRef);
    const rp = roughParcel(f, p);
    if (have) { have.feat = p; have.rough += Math.max(0, rp.pts); continue; }
    if (rp.drop && !atPin) { roughDropped++; flag(p, "prefilter", `left out before any check: ${rp.drop}`); continue; }
    cands.set(p.parcelRef, { key: p.parcelRef, parcelRef: p.parcelRef, feat: p, rough: Math.max(0, rp.pts) });
  }
  return { parcelsInRadius, roughDropped, outsideRadius };
}

/**
 * Which not-yet-read parcels get one of the `K` Consulta_DNPRC requests, in request order. Pure.
 * With a named street or for a new-build / rehab, part of the slots goes to the parcels closest to the pin (<= NEAR_PIN_M),
 * unless the pin looks snapped. A coarse search (neither) reserves none: its pin is too vague. They come first,
 * except that for an ordinary listing with a year the exact-year parcels and certificate energy hits stay ahead of them.
 * In that ordinary case a parcel known to be far from the listed year takes no near-pin slot.
 * With no such slot to give, the order is the plain tier queue.
 * `frontage` (parcels with an entrance on the listed street) comes before all of that: nearest entrance first — for an ordinary
 * listing with a year, within tier and exact year first, and a parcel known to be far from that year is not promoted.
 * The slots left over are shared out as above.
 */
export function pickFresh(
  fresh: Cand[], K: number, f: ListingFacts, order: (a: Cand, b: Cand) => number, snappedPin = false, frontage?: Map<string, number>,
): Cand[] {
  const tier = (c: Cand) => yearTier(f, candYear(c), energyHitOf(c));
  const dist = (c: Cand) => c.feat?.distanceM ?? c.b?.distanceM;
  const exact = (c: Cand) => !!f.yearBuilt && candYear(c) === f.yearBuilt;
  // Strictly tier by tier (within ±5 years, unknown, far). Within a tier, ICAEN-backed and parcel-only candidates share the slots.
  const queue = (pool: Cand[], n: number) => {
    const picked: Cand[] = [];
    for (let t = 0; t <= 2 && picked.length < n; t++) {
      const inTier = pool.filter((c) => tier(c) === t).sort(order);
      const icaen = inTier.filter((c) => c.b);
      const parcel = inTier.filter((c) => !c.b);
      const half = Math.ceil((n - picked.length) / 2);
      picked.push(...[...icaen.slice(0, half), ...parcel, ...icaen.slice(half)].slice(0, n - picked.length));
    }
    // exact-year parcels are requested first, so they survive if retries eat into the budget
    return picked.sort((a, b) => tier(a) - tier(b) || Number(exact(b)) - Number(exact(a)));
  };
  const bypass = newOrRehab(f);
  const byYear = !!f.yearBuilt && !bypass;
  const entrance = (c: Cand) => (c.parcelRef ? frontage?.get(c.parcelRef) : undefined);
  const onStreet = fresh
    .filter((c) => entrance(c) !== undefined && (bypass || tier(c) < 2))
    .sort((a, b) => (byYear ? tier(a) - tier(b) || Number(exact(b)) - Number(exact(a)) : 0) || entrance(a)! - entrance(b)! || b.rough - a.rough || a.key.localeCompare(b.key))
    .slice(0, K);
  // Near-pin quota + tier queue over whatever the street frontage left.
  const rest = (pool: Cand[], n: number) => {
    const quota = snappedPin || !(f.street || bypass) ? 0 : Math.min(NEAR_PIN_SLOTS, Math.floor(n * NEAR_PIN_SHARE));
    const close = pool
      .filter((c) => (dist(c) ?? Infinity) <= NEAR_PIN_M && (bypass || tier(c) < 2))
      .sort((a, b) => dist(a)! - dist(b)! || b.rough - a.rough || a.key.localeCompare(b.key));
    if (!quota || !close.length) return queue(pool, n);
    const ahead = bypass ? [] : queue(pool.filter((c) => exact(c) || (!!f.yearBuilt && energyHitOf(c))), n - quota);
    const near = close.filter((c) => !ahead.includes(c)).slice(0, quota);
    const first = [...ahead, ...near];
    return [...first, ...queue(pool.filter((c) => !first.includes(c)), n - first.length)];
  };
  // A pin the portal places at the address: the parcels at the pin come before everything else, nearest first.
  const door = (c: Cand) => (f.lat === undefined || f.lon === undefined ? undefined : exactPinDistance(f.lat, f.lon, c.feat ?? { distanceM: dist(c) })) ?? Infinity;
  const atPin = f.pinKind === "exact" && !snappedPin
    ? fresh.filter((c) => door(c) <= EXACT_PIN_NEAR_M).sort((a, b) => door(a) - door(b) || a.key.localeCompare(b.key)).slice(0, K)
    : [];
  const street = onStreet.filter((c) => !atPin.includes(c)).slice(0, K - atPin.length);
  const first = [...atPin, ...street];
  return [...first, ...rest(fresh.filter((c) => !first.includes(c)), K - first.length)];
}

/** Stage 3: read the unit list of every shortlisted parcel (cached ones are free), with one late retry of the failures. */
async function examineShortlist(shortlist: Cand[], ctx: RadiusCtx): Promise<{ failed: Map<Cand, string>; skipped: string[] }> {
  const { budget, warnings, budgetHit } = ctx;
  const failed = new Map<Cand, string>();
  const skipped: string[] = [];
  const examine = async (c: Cand) => {
    try {
      const base = await queryRef(c.parcelRef!, budget);
      c.units = base.units.length ? base.units : base.list;
      c.detailed = true;
      failed.delete(c);
    } catch (e) {
      if (!(e instanceof BudgetExceededError)) failed.set(c, (e as Error).message);
      else if (!failed.has(c)) skipped.push(c.parcelRef!);
    }
  };
  await mapLimit(shortlist, CADASTRE_CONCURRENCY, examine);
  // One more pass over the failures, later in time, if budget is left (helps short upstream hiccups, not a sustained outage).
  if (failed.size && budget.remaining > RESERVE) await mapLimit([...failed.keys()].slice(0, budget.remaining - RESERVE), CADASTRE_CONCURRENCY, examine);
  for (const [c, msg] of failed) warnings.push(`Cadastre unit list for ${c.parcelRef} failed: ${msg}`);
  if (skipped.length) budgetHit(`Cadastre unit list for ${skipped.join(", ")} skipped.`);
  return { failed, skipped };
}

/** Stage 4: score one candidate (certificates + Cadastre unit list). Undefined = not a candidate after all (other street, excluded numbers). */
function scoreCandidate(c: Cand, ctx: RadiusCtx): CandidateBuilding | undefined {
  const { f, radius, dead, excludeSet, anomalies } = ctx;
  if (c.parcelRef && dead.has(c.parcelRef)) return undefined;
  const units = c.units ?? [];
  // house number(s) + street check from the Cadastre list (parcel-only candidates)
  let number = c.b?.number ?? "?";
  let address = c.b?.address;
  if (!c.b && units.length) {
    const onStreet = units.filter((u) => streetMatches(u.street ?? u.address, f));
    if (f.street && !onStreet.length) return undefined; // other street: not what the listing says
    const portals = [...new Set((onStreet.length ? onStreet : units).map((u) => u.portal).filter((p): p is string => !!p))].sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
    const allowed = portals.filter((p) => numberAllowed(p, f));
    if (portals.length && !allowed.length) return undefined; // every portal of this parcel is excluded / out of range
    number = allowed[0] ?? "?";
    const u0 = (onStreet.length ? onStreet : units)[0];
    address = u0?.street && number !== "?" ? `${u0.street} ${number}` : u0?.street;
  }
  const an = units.length ? analyseParcel(units, f, c.feat?.year) : undefined;
  const cadYear = an?.year ?? c.feat?.year;
  const reasons: string[] = [];
  const parcelSig: Signals = { floorExists: an?.floorExists, m2OnFloor: an?.m2OnFloor };
  let score: number;
  let matches: CandidateCert[] = [];
  let certSignals: Signals | undefined;
  const yearFlags: string[] = [];
  if (c.b) {
    // Join each certificate to its own Cadastre unit (20-character reference): that flat's built m² is direct evidence.
    const unitM2 = new Map(units.filter((u) => u.areaM2).map((u) => [u.ref.toUpperCase(), u.areaM2!]));
    const all = (c.b._all ?? c.b.matches).map((m) => {
      const s = scoreCert(m.cert, f, cadYear);
      const built = unitM2.get(m.cert.cadastralRef?.replace(/\s/g, "").toUpperCase() ?? "");
      const sig = s.signals.floor === "miss" ? undefined : unitM2Signal(f, built);
      if (sig) {
        s.score += UNIT_M2_POINTS[sig];
        s.signals.unitM2 = sig;
        if (sig !== "miss") s.reasons.push(`the certified unit is ${built} m² built in the Cadastre (${sig === "fits" ? "fits" : "close to"} ${builtArea(f)} m² built)`);
      }
      return { ...m, ...s, ...(built ? { unitBuiltM2: built } : {}) };
    });
    all.sort((p, q) => q.score - p.score || (p.cert.id ?? "").localeCompare(q.cert.id ?? ""));
    for (const m of all) if (cadYear && m.cert.yearBuilt && Math.abs(m.cert.yearBuilt - cadYear) > 3) yearFlags.push(`ICAEN says ${m.cert.yearBuilt}, Cadastre says ${cadYear}`);
    matches = all.slice(0, 3);
    certSignals = all[0]?.signals;
    score = (all[0]?.score ?? 0) + (an?.points ?? 0);
    reasons.push(...(all[0]?.reasons ?? []));
  } else {
    const yp = yearPoints(f.yearBuilt, cadYear, "Cadastre year");
    parcelSig.year = yp.sig;
    score = tfScale(yp.pts, f.tf, "year", cadYear) + (an?.points ?? 0);
    reasons.push(...yp.reasons);
  }
  if (an) reasons.push(...an.reasons);
  const yearDiff = f.yearBuilt && cadYear ? Math.abs(cadYear - f.yearBuilt) : undefined;
  const bonus = yearDiff !== undefined && an?.floorExists === "yes" && an.m2OnFloor === "fits" ? structureBonus(yearDiff) : 0;
  let structureEv: ReturnType<typeof ev> | undefined;
  if (bonus) {
    // If no certificate here can be the listing's flat (right floor AND not a clearly different size), the building is simply
    // uncertified for that flat: other flats' floor and letter say nothing against it.
    const all = c.b ? c.b._all ?? c.b.matches : [];
    const otherFlatsOnly = all.length > 0 && certSignals?.kwh !== "exact" && certSignals?.co2 !== "exact" &&
      !all.map((m) => scoreCert(m.cert, f, cadYear).signals).some((s) => (s.floor === "match" || s.floor === "near") && s.area !== "miss");
    if (otherFlatsOnly) {
      const unit = { ...f, floor: undefined, energyLetter: undefined };
      const top = all.map((m) => scoreCert(m.cert, unit, cadYear)).sort((p, q) => q.score - p.score)[0];
      score = top.score + an!.points;
      certSignals = top.signals;
      reasons.length = 0;
      reasons.push(...top.reasons, ...an!.reasons, "the certificate(s) here are for other flats: their floor / letter differences are not counted");
    }
    score += bonus;
    reasons.push(yearDiff === 0
      ? `exact year ${cadYear} + floor ${f.floor} + flat size all match in the Cadastre`
      : `year ${cadYear} (listing says ${f.yearBuilt}, ±${yearDiff}) + floor ${f.floor} + flat size all match in the Cadastre`);
    structureEv = yearDiff === 0 ? ev("Cadastre year + floor + flat size (exact year)", LR_TABLE.structureExact)
      : yearDiff! <= 2 ? ev("Cadastre year + floor + flat size (year ±2)", LR_TABLE.structureNear)
      : ev("Cadastre year + floor + flat size (year ±5)", LR_TABLE.structureLoose);
  }
  const named = namesStreet(f.description, [address, ...cadastreAddressesOf(units), ...(c.b?._all ?? c.b?.matches ?? []).map((m) => m.cert.address)]);
  if (named) {
    score += STREET_POINTS + (named === "number" ? HOUSE_NUMBER_POINTS : 0);
    reasons.push(named === "number" ? "the listing text gives this street and house number" : "the listing text names this street");
  }
  if (an?.undivided && c.parcelRef && !excludeSet.has(c.parcelRef))
    anomalies.set(c.parcelRef, {
      parcelRef: c.parcelRef, kind: "undivided", why: an.reasons[0].replace(/^Cadastre: /, ""), distanceM: c.feat?.distanceM ?? c.b?.distanceM, address,
      year: cadYear, dwellings: c.feat?.dwellings, areaM2: an.undividedM2, use: c.feat?.use, facadePhoto: facadePhotoUrl(c.parcelRef), cadastreLink: sedeUrl(c.parcelRef),
    });
  const conf = confidenceFor(certSignals, parcelSig, f);
  if (!units.length) score -= UNEXAMINED_POINTS;
  const d = c.feat?.distanceM ?? c.b?.distanceM;
  const jittered = f.pinKind === "jittered" && !ctx.snappedPin;
  const far = jittered ? jitteredPinPoints(d) : pinPenalty(d, ctx.snappedPin, ctx.pinTier);
  if (far) {
    score += far;
    if (far <= -1) reasons.push(jittered && d! < JITTER_FREE_M ? `${d} m from a map pin the portal moves away from the address` : `${d} m from the map pin — portal pins are rarely that far off`);
  }
  const atDoor = f.pinKind === "exact" ? exactPinDistance(ctx.lat, ctx.lon, c.feat ?? { distanceM: d }) : undefined;
  if (atDoor !== undefined) {
    const pts = exactPinPoints(atDoor);
    score += pts;
    if (pts >= 1) reasons.push(`the portal places its map pin at the address, ${atDoor < 3 ? "on" : `${atDoor} m from`} this building`);
  }
  const entrance = c.parcelRef ? ctx.frontage?.get(c.parcelRef) : undefined;
  if (entrance !== undefined) {
    // A new development's pin marks the site, not a door.
    const atDoor = f.pinKind === "exact" && !ctx.snappedPin && !f.newBuild;
    const pts = atDoor ? Math.max(frontagePoints(entrance), exactEntrancePoints(entrance)) : frontagePoints(entrance);
    score += pts;
    if (pts >= 1) reasons.push(`its entrance on the listed street is ${entrance} m from the map pin`);
  }
  const at = pos(c) as { lat?: number; lon?: number };
  if (ctx.barri && at.lat !== undefined && metresOutside(ctx.barri, at.lat, at.lon!) > BARRI_MARGIN_M) {
    score -= BARRI_POINTS;
    reasons.push(`outside ${ctx.barri.name}, the barri the listing states`);
  }
  if (d !== undefined) parcelSig.distance = d <= radius / 3 ? "near" : d <= (2 * radius) / 3 ? "mid" : "far";
  score = roundScore(score);
  const ref = c.parcelRef;
  const cand: CandidateBuilding = {
    number,
    address,
    parcelRef: ref,
    postalCode: c.b?.postalCode,
    bestScore: score,
    score,
    confidence: conf.confidence,
    confidenceWhy: conf.why,
    reasons: [...new Set(reasons)],
    signals: { ...(certSignals ?? {}), ...parcelSig },
    ...(matches[0] ? { energyDeviation: energyDeviation(matches[0].cert, f) } : {}),
    ...pos(c),
    ...(d !== undefined ? { distanceM: d } : {}),
    source: c.b ? (an || c.feat ? "icaen+cadastre" : "icaen") : "cadastre",
    facadePhoto: ref ? facadePhotoUrl(ref) : undefined,
    cadastreLink: ref ? sedeUrl(ref) : undefined,
    cadastreAddresses: cadastreAddressesOf(units),
    icaenAddresses: mergeAddresses((c.b?._all ?? c.b?.matches ?? []).map((m) => m.cert.address)),
    cadastre: ref
      ? {
          year: cadYear,
          dwellings: c.feat?.dwellings,
          buildingUnits: c.feat?.buildingUnits,
          residentialFlats: an?.residentialFlats,
          nonFlatUnitsExcluded: an?.excludedUnits,
          residentialFloors: an?.floors,
          claimedFloorExists: an?.floorExists,
          claimedFloorFlatsM2: an?.claimedFlatsM2,
          ...(c.feat?.floorsAboveGround !== undefined ? { floorsAboveGround: c.feat.floorsAboveGround } : {}),
          ...(an?.undivided ? { undivided: true } : {}),
          examined: !!c.detailed,
        }
      : undefined,
    ...(yearFlags.length ? { yearFlags: [...new Set(yearFlags)].slice(0, 3) } : {}),
    matches,
  };
  if (structureEv) setExtraEvidence(cand, structureEv);
  return cand;
}

/** New-build listing: plots with no building at all (the Cadastre still files them as land) are the likeliest site. */
async function addVacantPlots(ctx: RadiusCtx, out: CandidateBuilding[]): Promise<void> {
  const { f, lat, lon, radius, budget, warnings, budgetHit, feats, excludeSet, anomalies } = ctx;
  if (!f.newBuild) return;
  if (budget.remaining > RESERVE) {
    try {
      const built = new Set(feats.keys());
      for (const p of await fetchVacantPlots(bboxAround(lat, lon, radius), built, budget)) {
        const d = Math.round(distanceM(lat, lon, p.lat, p.lon));
        if (d > radius || (ctx.circles && !insideAllCircles(p.lat, p.lon, ctx.circles)) || (p.areaM2 !== undefined && p.areaM2 < MIN_PLOT_M2) || excludeSet.has(p.parcelRef)) continue;
        anomalies.set(p.parcelRef, {
          parcelRef: p.parcelRef, kind: "no_building", why: `plot${p.areaM2 ? ` of ${p.areaM2} m²` : ""} with no building in the Cadastre (land / under construction)`,
          distanceM: d, areaM2: p.areaM2, facadePhoto: facadePhotoUrl(p.parcelRef), cadastreLink: sedeUrl(p.parcelRef),
        });
        // The plot is also ranked: a development for sale on plan stands on exactly such a plot. No unit list can support or
        // contradict it, so it scores a fixed amount, the pin distance, and nothing else.
        const reasons = [`new-build listing: plot${p.areaM2 ? ` of ${p.areaM2} m²` : ""} with no building in the Cadastre yet`];
        let score = VACANT_PLOT_POINTS + pinPenalty(d, ctx.snappedPin, ctx.pinTier);
        if (f.pinKind === "exact") {
          const pts = exactPinPoints(d);
          score += pts;
          if (pts >= 1) reasons.push(`the portal places its map pin at the address, ${d} m from the centre of this plot`);
        }
        score = roundScore(score);
        out.push({
          number: "?", parcelRef: p.parcelRef, bestScore: score, score, confidence: "low", confidenceWhy: "an empty plot: nothing but its position can be checked",
          reasons, signals: {}, lat: +p.lat.toFixed(6), lon: +p.lon.toFixed(6), distanceM: d, source: "cadastre",
          facadePhoto: facadePhotoUrl(p.parcelRef), cadastreLink: sedeUrl(p.parcelRef), matches: [],
        } as CandidateBuilding);
      }
    } catch (e) {
      if (e instanceof BudgetExceededError) budgetHit("empty-plot lookup skipped.");
      else warnings.push(`Cadastre empty-plot lookup failed: ${(e as Error).message}`);
    }
  } else budgetHit("empty-plot lookup skipped.");
}

export async function findByRadius(f: ListingFacts, topBuildings: number, budget: Budget = new Budget(SUBREQUEST_CAP), reserve = 0) {
  const warnings: string[] = [];
  const lat = f.lat!;
  const lon = f.lon!;
  let radius = f.radiusM ?? DEFAULT_RADIUS_M;
  if (radius > MAX_RADIUS_M) { warnings.push(`radius_m capped at ${MAX_RADIUS_M} (asked ${radius}).`); radius = MAX_RADIUS_M; }
  if (radius < 10) radius = 10;
  if (lat < 40.4 || lat > 42.95 || lon < 0.1 || lon > 3.4) warnings.push("The pin is outside Catalonia — ICAEN certificates only exist there; Cadastre results may still be valid.");
  const budgetHit = (what: string) => warnings.push(`Subrequest budget (${budget.cap}) reached: ${what}`);

  // 0. Pin quality. Widening applies to a default radius only (an explicit radius_m is the caller's choice), when the
  //    caller opted in (widenSnappedPin) or the portal itself says the address is hidden.
  const meta = inspectMetadata(f.portalMetadata);
  const mayWiden = f.radiusM === undefined && (f.widenSnappedPin ?? meta.showAddress === false);
  const signals: PinSignals = { lat, lon, showAddress: meta.showAddress };
  if (f.widenSnappedPin || f.portalMetadata) Object.assign(signals, await centroidPoints({ lat, lon, street: f.street, neighborhood: meta.neighborhood }, budget));
  let pin: PinQuality = assessPin(signals, radius);
  if (mayWiden) radius = Math.max(radius, pin.effectiveRadiusM);

  // Keep the tourist-flat check affordable whatever the Cadastre does (released by the enrichment step).
  const municipality = f.municipality?.trim();
  if (nearBarcelona(lat, lon) && (!municipality || /^barcelona$/i.test(municipality)))
    budget.hold(Math.max(0, Math.min(HUT_HOLD, budget.remaining - 6)));

  // 1. ICAEN certificates in the circle
  let certs: Awaited<ReturnType<typeof certsInRadius>>["certs"] = [];
  const loadCerts = async () => {
    try {
      const r = await certsInRadius(lat, lon, radius, { extraWhere: f.street ? buildWhere(f) : undefined, budget });
      certs = r.certs;
      if (r.truncated) icaenPartial = true;
      if (r.truncated) warnings.push("ICAEN returned the maximum number of rows for this circle — shrink radius_m for complete coverage.");
    } catch (e) {
      icaenPartial = true;
      if (e instanceof BudgetExceededError) budgetHit("ICAEN lookup skipped.");
      else warnings.push(`ICAEN radius lookup failed: ${(e as Error).message}`);
    }
  };

  // 2a. Cadastre parcels in the circle (bulk WFS tiles, in parallel)
  const feats = new Map<string, ParcelFeature>();
  let mapPartial = false; // a map tile was skipped or failed
  let icaenPartial = false;
  const loadParcels = async () => {
    mapPartial = false;
    const addAll = (ps: ParcelFeature[]) => { for (const p of ps) feats.set(p.parcelRef, p); };
    // The static Barcelona index answers without a subrequest. Only for a circle wholly inside the city: the neighbouring
    // towns are not in it, so without the barri outlines (or across the border) the live map is asked.
    if (!getPreIndex()?.buildingsInBBox && barrisLoaded() && insideBarcelona(lat, lon, radius)) {
      const local = queryParcelsSummary(bboxAround(lat, lon, radius));
      if (local?.length) return addAll(local);
    }
    // All tiles of one circle share one edge-cache entry (1 read + 1 write instead of 2 per tile).
    const setKey = `wfsbu-set:${lat.toFixed(5)},${lon.toFixed(5)},${radius}`;
    const stored = await bundleGet<ParcelFeature[]>(setKey, budget);
    if (stored) return addAll(stored);
    const tiles = tileBBox(bboxAround(lat, lon, radius), radius <= 150 ? 1 : 2, { lat, lon, radiusM: radius });
    const planned = Math.max(0, Math.min(tiles.length, budget.remaining - RESERVE - 1));
    if (planned < tiles.length) budgetHit(`only ${planned} of ${tiles.length} Cadastre map tiles requested — parcel coverage is partial.`);
    if (planned < tiles.length) mapPartial = true;
    const got: ParcelFeature[] = [];
    let todo = tiles.slice(0, planned).map((t, i) => ({ t, i }));
    // Second round for tiles that failed: without the map there is nothing to examine.
    for (let round = 0; round < 2 && todo.length; round++) {
      if (round && budget.remaining <= RESERVE + 4) break;
      const settled = await Promise.allSettled(todo.map(({ t }) => fetchBuildings(t, budget, { edge: false })));
      const failed: typeof todo = [];
      settled.forEach((s, k) => {
        if (s.status === "fulfilled") got.push(...s.value);
        else failed.push(todo[k]);
      });
      if (round === 1 || budget.remaining <= RESERVE + 4)
        settled.forEach((s, k) => {
          if (s.status !== "rejected") return;
          if (s.reason instanceof BudgetExceededError) budgetHit(`Cadastre map tile ${todo[k].i + 1}/${tiles.length} skipped.`);
          else warnings.push(`Cadastre parcel tile ${todo[k].i + 1}/${tiles.length} failed: ${(s.reason as Error).message} — coverage is partial.`);
        });
      todo = failed;
    }
    if (todo.length) mapPartial = true;
    addAll(got);
    if (!mapPartial) await bundlePut(setKey, got, budget);
  };
  await loadCerts();
  await loadParcels();

  // Façade check needs the footprints: a pin in the middle of a street is re-searched once with a wider circle.
  pin = assessPin({ ...signals, buildings: [...feats.values()].flatMap((p) => (p.envelope ? [p.envelope] : [])) }, f.radiusM ?? DEFAULT_RADIUS_M);
  if (mayWiden && pin.effectiveRadiusM > radius) {
    radius = pin.effectiveRadiusM;
    await loadCerts();
    await loadParcels();
  }
  pin = { ...pin, effectiveRadiusM: radius };
  // A pin the portal places at the address often stands in the street before the door: that is not a snapped pin.
  if (f.pinKind === "exact") pin = { ...pin, snappedLikely: false };
  if (pin.snappedLikely) warnings.push(`The map pin looks ${pin.quality.replace("_", " ")} (${pin.reasons.join("; ")}).${mayWiden ? ` Searched ${radius} m.` : " Consider radius_m=300."}`);

  // Several portal circles: the circle at lat / lon is the smallest, so everything fetched lies in it; only the parcels and certificates
  // inside ALL active circles stay. An intersection with nothing in it falls back to the smallest circle.
  let tightening = f.circleTightening;
  let circles: PortalCircle[] | undefined;
  if (tightening) {
    const inSmallest = [...feats.values()].filter((p) => p.envelope && p.lat !== undefined && p.lon !== undefined && distanceM(lat, lon, p.lat, p.lon) <= radius);
    const stay = (la: number | undefined, lo: number | undefined) => la === undefined || lo === undefined || insideAllCircles(la, lo, tightening!.activeCircles);
    const parcelsStay = inSmallest.filter((p) => stay(p.lat, p.lon)).length;
    const certsStay = certs.filter((c) => stay(c.lat, c.lon));
    if (tightening.activeCircles.length > 1 && parcelsStay === 0 && certsStay.length === 0 && inSmallest.length + certs.length >= 1) {
      tightening = fallBackToSmallest(tightening, { before: inSmallest.length, after: 0 });
      warnings.push(`The portal circles overlap but no parcel or certificate lies in all of them: the smallest circle (${describeCircle(tightening.activeCircles[0])}) was searched instead.`);
    } else {
      tightening = { ...tightening, parcelsBeforeIntersection: inSmallest.length, parcelsAfterIntersection: parcelsStay };
      if (tightening.activeCircles.length > 1) {
        certs = certsStay;
        circles = tightening.activeCircles;
        warnings.push(`${tightening.activeCircles.length} portal circles intersect: ${parcelsStay} of the ${inSmallest.length} parcels in the smallest circle lie in all of them.`);
      }
    }
  }

  // Energy figures no certificate in town has would only penalise every certificate here: drop them before scoring.
  const checked = await ignoreUnmatchedEnergy(f, certs, budget, warnings);
  f = TF_ADJUST ? { ...checked.facts, tf: computeTf(certs) } : checked.facts;

  // Parcels whose every certificate is excluded / outside number_from..number_to are out for good.
  const byParcel = new Map<string, { allowed: boolean }>();
  for (const c of certs) {
    const k = c.cadastralRef?.slice(0, 14);
    if (!k) continue;
    const ok = numberAllowed(houseNumber(c), f);
    byParcel.set(k, { allowed: (byParcel.get(k)?.allowed ?? false) || ok });
  }
  const dead = new Set([...byParcel].filter(([, v]) => !v.allowed).map(([k]) => k));

  if (!icaenPartial && unregisteredCertificate(f, certs)) {
    f = { ...f, unregisteredEnergy: true };
    warnings.push("No certificate inside the circle agrees with the listing's energy figures, so the listing's certificate is probably not registered there: a certificate that differs is not counted against its building.");
  }

  const cands = new Map<string, Cand>();
  for (const b of rank(certs, f, 100000) as (CandidateBuilding & { _all?: CandidateCert[] })[]) {
    const key = b.parcelRef ?? `#${b.address ?? b.number}`;
    cands.set(key, { key, parcelRef: b.parcelRef, b, rough: b.bestScore + (namesStreet(f.description, [b.address]) ? STREET_POINTS : 0) });
  }

  // 2b. Filter the parcels
  // Pagination: parcels earlier calls already examined (exclude_refs) are skipped by the request cap and the anomaly list.
  const excludeRefs = f.excludeRefs ?? [];
  const excludeSet = new Set(excludeRefs);
  const ctx: RadiusCtx = { f, lat, lon, radius, budget, warnings, budgetHit, feats, cands, dead, excludeSet, anomalies: new Map(), snappedPin: pin.snappedLikely, pinTier: pinTierOf(pin, f.street), barri: findBarri(f.neighbourhood ?? meta.neighborhood), circles };
  const { anomalies } = ctx;
  const { parcelsInRadius, roughDropped, outsideRadius } = filterParcels(ctx);

  // Pagination: parcels earlier calls already examined leave the list before the request cap is applied.
  // Their unit lists are usually still cached (memory, or the edge bundle of this pin): those are re-scored for free below, so
  // every page returns the ranking merged over all pages so far. Only parcels whose list is gone are really left out.
  let excluded = 0;

  // 3. Per-parcel detail for the shortlist
  const withRef = [...cands.values()].filter((c) => c.parcelRef);
  const tier = (c: Cand) => yearTier(f, candYear(c), energyHitOf(c));
  // year proximity first (so Consulta_DNPRC subrequests are not spent on other decades), then rough score plus the other cheap
  // signals, then distance
  const prio = (c: Cand) => c.rough + (c.feat ? cheapPoints(f, c.feat, { barri: ctx.barri, snappedPin: ctx.snappedPin }) : 0);
  const order = (a: Cand, b: Cand) => tier(a) - tier(b) || prio(b) - prio(a) || cmpDist(a.feat?.distanceM ?? a.b?.distanceM, b.feat?.distanceM ?? b.b?.distanceM) || a.key.localeCompare(b.key);
  // Unit lists this pin has already been answered (this isolate, or another one via the edge cache) are free: examine those,
  // then spend the budget on new parcels in priority order — so a repeat call reaches parcels the first one could not.
  const setKey = `dnprc-set:${lat.toFixed(4)},${lon.toFixed(4)}`;
  type Lists = Record<string, Awaited<ReturnType<typeof queryRef>>>;
  const stored = (await bundleGet<Lists>(setKey, budget)) ?? {};
  for (const [ref, v] of Object.entries(stored)) if (!peek(unitListKey(ref))) seed(unitListKey(ref), v);
  let merged = 0; // excluded parcels re-scored from the cache
  for (const ref of excludeRefs) {
    const c = cands.get(ref);
    if (!c) continue;
    if (peek(unitListKey(ref)) && merged < MAX_RESCORED) { merged++; continue; }
    if (!dead.has(ref)) excluded++;
    cands.delete(ref);
  }
  const live = withRef.filter((c) => cands.has(c.key));
  const earlier = live.filter((c) => excludeSet.has(c.parcelRef!)); // examined by earlier pages, list cached
  const known = [...earlier, ...live.filter((c) => !excludeSet.has(c.parcelRef!) && peek(unitListKey(c.parcelRef!))).sort(order).slice(0, MAX_EXAMINED)];
  let fresh = live.filter((c) => !peek(unitListKey(c.parcelRef!)));
  // A block-sharded store (KV) answers many parcels per read: take its hits first, so that one pass covers a warm area.
  const store = getPreIndex();
  if (store?.prefetchUnitBlocks && fresh.length) {
    const hits = await store
      .prefetchUnitBlocks([...fresh].sort(order).map((c) => c.parcelRef!), budget, { keepFree: RESERVE + 6, maxBlocks: 16, maxConsecutiveEmpty: 4 })
      .catch(() => new Map<string, CadastreUnit[]>());
    for (const [ref, units] of hits) seed(unitListKey(ref), { units, list: [], errors: [] });
    const taken = new Set(fresh.filter((c) => hits.has(c.parcelRef!)).sort(order).slice(0, Math.max(0, MAX_EXAMINED - (known.length - earlier.length))));
    known.push(...taken);
    fresh = fresh.filter((c) => !taken.has(c));
  }
  // Places the description names shrink the circle before any unit list is requested.
  let searchNarrowing: SearchNarrowing | undefined;
  let outsideAnchors: Cand[] = []; // only when the listing names a street: may take the slots the anchors leave unused
  if (f.description?.trim() || f.poiConstraints?.length) {
    const capacity = Math.min(MAX_PARCEL_DETAIL, Math.max(0, budget.remaining - RESERVE));
    // geocoder requests are only worth it when not every parcel can be inspected anyway
    const { anchors, unresolved } = await resolveAnchors(f, certs, { lat, lon }, budget, { online: fresh.length > capacity, keepFree: RESERVE + 1 });
    if (anchors.length && live.length) {
      const inside = (c: Cand) => { const p = pos(c) as { lat?: number; lon?: number }; return withinAnchors(anchors, p.lat, p.lon); };
      const hits = live.filter(inside).length;
      const fallback = hits === 0;
      if (!fallback) {
        if (f.street) outsideAnchors = fresh.filter((c) => !inside(c));
        fresh = fresh.filter(inside); // unit lists already cached are free: those stay
      }
      searchNarrowing = {
        anchors: anchors.map((a) => ({ name: a.name, type: a.type, radiusM: a.radiusM, source: a.source })),
        parcelsBefore: live.length,
        parcelsAfter: fallback ? live.length : hits,
        fallback,
        ...(unresolved.length ? { unresolved } : {}),
      };
      const names = anchors.map((a) => `${a.name} (≤ ${a.radiusM} m)`).join(", ");
      warnings.push(fallback
        ? `Description clues (${names}) match none of the ${live.length} candidate parcels — ignored for narrowing, the whole circle was searched.`
        : `Description clues (${names}) narrowed the parcels to inspect from ${live.length} to ${hits}; a follow-up call with exclude_refs = pagination.nextExcludeRefs reaches the others.`);
    }
  }
  // Entrances on the listed street (one request, ahead of the unit lists so a dense circle cannot use it up).
  if (f.street && !pin.snappedLikely && budget.remaining > RESERVE) {
    try {
      ctx.frontage = frontageDistances(await fetchAddresses(bboxAround(lat, lon, radius), budget), f.street, lat, lon);
    } catch (e) {
      if (e instanceof BudgetExceededError) budgetHit("street entrance lookup skipped.");
      else warnings.push(`Cadastre address lookup failed: ${(e as Error).message}`);
    }
  }
  // Core examination comes first: only RESERVE (retries / per-unit fallback) and HUT_HOLD (tourist flats) are kept — and,
  // with a write-back store, a few requests (held, so no retry can spend them) to save what is read now for later searches.
  const flushReserve = store?.flushUnitLists && budget.remaining > RESERVE + 6 ? Math.min(4, Math.max(2, Math.floor((budget.remaining - RESERVE) / 8))) : 0;
  budget.hold(flushReserve);
  // A new-build listing's site is often an empty plot: its lookup comes last, so its requests are set aside now.
  const plotHold = f.newBuild ? Math.min(PLOT_HOLD, Math.max(0, budget.remaining - RESERVE - 6)) : 0;
  budget.hold(plotHold);
  const K = Math.max(0, Math.min(MAX_PARCEL_DETAIL, MAX_EXAMINED - (known.length - earlier.length), budget.remaining - RESERVE));
  // An entrance on the listed street outweighs the description's places.
  const onStreet = outsideAnchors.filter((c) => ctx.frontage?.has(c.parcelRef!));
  const picked = pickFresh([...fresh, ...onStreet], K, f, order, ctx.snappedPin, ctx.frontage);
  if (outsideAnchors.length) {
    picked.push(...pickFresh(outsideAnchors.filter((c) => !onStreet.includes(c)), K - picked.length, f, order, ctx.snappedPin));
    const extra = picked.filter((c) => outsideAnchors.includes(c)).length;
    if (extra) warnings.push(`${extra} of the parcels inspected lie outside the places the description names: they are on the listed street or took unused slots.`);
  }
  const shortlist = [...known, ...picked];

  const { failed, skipped } = await examineShortlist(shortlist, ctx);
  // Unit lists just read from the live Cadastre go to the self-filling store, if one is bound (never at the cost of the reserve).
  budget.unhold(flushReserve);
  await store?.flushUnitLists?.(budget, RESERVE).catch(() => 0);
  if (picked.some((c) => c.detailed)) {
    const lists: Lists = { ...stored };
    for (const c of shortlist) {
      const v = c.detailed ? peek<Lists[string]>(unitListKey(c.parcelRef!)) : undefined;
      if (v) lists[c.parcelRef!] = v;
    }
    await bundlePut(setKey, lists, budget);
  }
  // Rare fallback: the list lacked use/area -> read a capped number of units for the top candidates only.
  const needDetail = shortlist.filter((c) => c.units?.length && !c.units.every((u) => u.use !== undefined)).sort(order).slice(0, DETAIL_TOP);
  for (const c of needDetail) {
    if (budget.remaining <= RESERVE) { budgetHit("per-unit Cadastre detail skipped."); break; }
    try {
      const max = Math.min(UNITS_PER_FALLBACK, budget.remaining - RESERVE);
      const cb = await buildingFromRef(c.parcelRef!, { detail: true, maxUnits: max, claimedFloor: f.floor, budget });
      if (cb.unitList?.length) c.units = cb.unitList;
    } catch (e) {
      if (e instanceof BudgetExceededError) { budgetHit("per-unit Cadastre detail cut short."); break; }
      warnings.push(`Per-unit Cadastre detail for ${c.parcelRef} failed: ${(e as Error).message}`);
    }
  }

  // 4. Score
  const out: CandidateBuilding[] = [];
  for (const c of cands.values()) {
    const cand = scoreCandidate(c, ctx);
    if (cand) out.push(cand);
  }
  applyRarity(out, computeRarity(certs, { ...f, radiusM: radius }, rarityScope({ ...f, radiusM: radius }, "radius")));
  capSharedExactPair(out, certs, f);
  budget.unhold(plotHold);
  await addVacantPlots(ctx, out);
  out.sort((a, b) => b.bestScore - a.bestScore || (a.energyDeviation ?? 0) - (b.energyDeviation ?? 0) || cmpDist(a.distanceM, b.distanceM) || (a.parcelRef ?? a.number).localeCompare(b.parcelRef ?? b.number));
  const anomalyList = sortAnomalies([...anomalies.values()], !!f.newBuild);
  const bestConf = out[0]?.confidence;
  if (anomalyList.length && (f.newBuild || bestConf !== "high"))
    warnings.push(f.newBuild
      ? `New-build listing: ${anomalyList.length} parcel(s) in the circle are empty plots, other uses or undivided buildings — see anomalies; the Cadastre usually still shows the old state of such a site.`
      : `${anomalyList.length} parcel(s) in the circle could not be judged normally (undivided building, other use, or left out by the year / size pre-filter) — see anomalies if no candidate convinces.`);

  const examinedRefs = shortlist.filter((c) => c.detailed).map((c) => c.parcelRef!.slice(0, 14));
  const examined = examinedRefs.length;
  const unexamined = live.length - examined;
  const icaenOnly = live.filter((c) => !c.feat).length;
  const coverage = {
    totalInRadius: mapPartial ? null : parcelsInRadius, // null = unknown: the Cadastre map was not (fully) loaded
    filtered: live.length, // parcels still possible after the year / dwellings / exclusion pre-filter
    examined,
    unexamined,
    partial: unexamined > 0 || mapPartial || icaenPartial,
    excluded, // skipped because of exclude_refs (not part of filtered)
    remaining: unexamined,
    complete: !(unexamined > 0 || mapPartial || icaenPartial), // nothing left unexamined among filtered, all sources loaded
    ...(mapPartial ? { status: parcelsInRadius ? ("partial" as const) : ("failed" as const), totalInRadiusAtLeast: parcelsInRadius } : {}),
    ...(roughDropped ? { droppedByPrefilter: roughDropped } : {}),
    ...(icaenOnly ? { icaenOnlyParcels: icaenOnly } : {}),
    ...(failed.size ? { failed: [...failed.keys()].map((c) => c.parcelRef!) } : {}),
    ...(skipped.length ? { skippedForBudget: skipped.length } : {}),
  };
  if (mapPartial)
    warnings.push(`Parcel coverage is UNKNOWN: the Cadastre parcel map ${parcelsInRadius ? "loaded only partly" : "could not be loaded"}, so totalInRadius is null. Candidates come from ${parcelsInRadius ? "the loaded tiles and " : ""}ICAEN certificates only — run the search again.`);
  if (unexamined > 0)
    warnings.push(`Partial coverage: examined ${examined} of ${live.length} filtered parcels — ${unexamined} further parcels in range were not examined individually (subrequest budget or failed lookups); the right building may be among them. Call again with exclude_refs = pagination.nextExcludeRefs to examine the next batch, or tighten radius_m or add street/number_from/number_to to focus.`);
  if (budget.refused) warnings.push(`${budget.refused} request(s) were refused by the subrequest budget; results degrade gracefully but may be incomplete.`);

  return {
    query: f,
    ...(checked.ignoredEnergy ? { ignoredEnergy: checked.ignoredEnergy } : {}),
    mode: f.street ? ("street+radius" as const) : ("radius" as const),
    pin: { lat, lon },
    radiusM: radius,
    ...(tightening ? { circleTightening: tightening } : {}),
    pinQuality: pin,
    certificatesInRadius: certs.length,
    parcelsInRadius: mapPartial ? null : parcelsInRadius,
    parcelsRoughFiltered: roughDropped,
    parcelsRoughFilteredMeaning: "Number of parcels REMOVED by the pre-filter (build year, dwellings) before any per-parcel check. coverage.filtered is the number that REMAINED.",
    coverageMeaning: "coverage: totalInRadius = residential parcels of the Cadastre map inside the radius (all uses for a new-build / rehab listing; null if unknown); filtered = still possible after the pre-filter and exclusions, plus icaenOnlyParcels (certificates with no residential footprint); examined + unexamined (= remaining) = filtered; excluded = parcels skipped through exclude_refs; failed = unit list errored after retries.",
    radiusRule: `A building is in range when its distanceM (footprint centre, else certificate point) is <= ${radius} m.`,
    ...(outsideRadius.length ? { outsideRadius: outsideRadius.sort((a, b) => a.distanceM - b.distanceM).slice(0, 10) } : {}),
    parcelsExamined: examined,
    coverage,
    pagination: {
      examinedRefs,
      excludedRefsCount: excluded,
      mergedFromEarlierPages: merged,
      rankingScope: merged ? "merged: candidates include the parcels examined by earlier pages (their unit lists were still cached)" : excludeRefs.length ? "this page only: earlier pages' unit lists were no longer cached, keep the earlier results" : "this page",
      nextExcludeRefs: [...new Set([...excludeRefs, ...examinedRefs])],
      remaining: unexamined,
      hasMore: unexamined > 0,
    },
    ...(searchNarrowing ? { searchNarrowing } : {}),
    ...(anomalyList.length ? {
      anomalies: anomalyList.slice(0, MAX_ANOMALIES),
      anomaliesTotal: anomalyList.length,
      anomaliesMeaning: "Parcels inside the radius that the scoring cannot judge on equal terms (for a new-build / rehab listing, other-use parcels are also scored): no_building = plot without a building (new-build site), undivided = the Cadastre lists one huge unit (no flats to compare), prefilter = dropped for year / size before any check, non_residential = filed under another use. Check them by façade photo when no candidate is convincing.",
    } : {}),
    candidates: out.slice(0, topBuildings),
    warnings,
    subrequestsUsed: budget.used,
    subrequestBudget: budget.cap,
    note:
      "Candidates merge ICAEN certificates and Cadastre parcels (deduped by 14-char parcel ref). confidence: high = kWh/m² AND CO₂ " +
      "match one certificate exactly (or are matched by only one building in the circle), or exact kWh + area + floor without CO₂; medium = a ±2% " +
      "near-match, one energy figure + another fact, or Cadastre year + floor + flat size all fit; low = weaker. distanceM is from your pin to the Cadastre building (ICAEN pin when no Cadastre footprint). " +
      "Confirm visually with facadePhoto. Cadastre floor counts come from the unit list; parking/storage/basement units are ignored.",
  };
}
