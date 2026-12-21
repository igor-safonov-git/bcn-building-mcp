// Deterministic listing -> building matcher.
//
// Idea: a flat for sale must have a registered energy certificate (mandatory since 2013),
// and the ICAEN register lists street, number, floor, door, area, build year,
// energy letter and kWh/m² for every certificate. Facts printed in the listing
// (area, floor, year, letter, kWh, CO2) are matched against every certificate on
// the street. Same inputs + same data = same ranking.
import { getJson, Budget, SUBREQUEST_CAP, BudgetExceededError, mapLimit, CADASTRE_CONCURRENCY } from "./http.js";
import { mapRow, EnergyCert, certsByValue, valueTolerance, isWholeBuildingCert, latestPerUnit, daysBeforeListing } from "./icaen.js";
import { detectPlaceholderEnergy, describeEnergy, mergeIgnored, IgnoredEnergy } from "./energy.js";
import { cadastreYear, fetchBuildings, facadePhotoUrl, sedeUrl, queryRef } from "./cadastre.js";
import { mergeAddresses, cadastreAddressesOf } from "./addresses.js";
import { bboxAround, distanceM } from "./geo.js";
import { findByRadius, analyseParcel } from "./listingRadius.js";
import { findByCertNumber, findByValue } from "./listingValue.js";
import type { PoiConstraint } from "./poi.js";
import { heatingPoints } from "./heating.js";
import { ev, LR_TABLE, annotateBayes, rankByFromEnv, type Evidence, type RankBy } from "./bayes.js";
import { enrichListing, emptyEnrichment } from "./listingExtras.js";
import { withTextClues } from "./textClues.js";
import { prepare, finish, poiSkipList, WIDE_TOP } from "./postProcess.js";
import type { PortalListing } from "./crossPortal.js";
import type { PortalMetadata, PinQuality } from "./portalMetadata.js";
import type { PortalCircleInput, CircleTightening } from "./portalCircles.js";

const DATASET = "https://analisi.transparenciacatalunya.cat/resource/j6ii-t3w2.json";

export type PinKind = "exact" | "jittered";

export interface ListingFacts {
  certNumber?: string; // ICAEN registration number (num_cas): direct lookup, beats every other input
  street?: string; // "Carrer de Pallars" — optional when lat/lon, cert_number or a kWh/CO₂ value are given
  municipality?: string; // "Barcelona" (street-only lookups default to Barcelona)
  neighbourhood?: string; // the barri the portal states ("el Putxet i el Farró"); radius mode, Barcelona
  lat?: number; // the portal's approximate map pin
  lon?: number;
  radiusM?: number; // default 150, max 300 (only with lat/lon)
  /**
   * Location circles several portals draw for the same flat (`lng` is accepted for `lon`; no radius = 150 m). With the pin and the
   * circles of confident cross-portal duplicates they are intersected (smallest circle = fetch region), outliers dropped. lat/lon may then be left out.
   */
  portalCircles?: PortalCircleInput[];
  /** Set internally by `prepare`: which circles apply (reported as `circleTightening`; stays on the facts across sweep passes). */
  circleTightening?: CircleTightening;
  excludeNumbers?: (string | number)[]; // house numbers already ruled out, e.g. ["12", "14B"]
  postalCode?: string; // "08018" — strongly recommended for long streets
  areaM2?: number; // built (construida) by default — see areaType
  areaType?: "built" | "useful"; // how to read areaM2; listings usually show built (construida)
  usableM2?: number; // useful area (útil) when the listing shows both: compared directly with ICAEN, tightly
  floor?: string; // "3", "bajo", "principal", "ático", "entresuelo"
  altFloor?: string; // set internally: the description states another floor than `floor`; both are treated as possible
  tf?: TfStats; // set internally: how common each value is among the certificates searched
  unregisteredEnergy?: boolean; // set internally: no certificate nearby agrees with the listing's figures, so a mismatch costs nothing
  yearBuilt?: number;
  energyLetter?: string; // A–G as shown in listing
  energyKwhM2?: number; // consumption value, if the listing shows it
  co2KgM2?: number;
  numberFrom?: number;
  numberTo?: number;
  excludeRefs?: string[]; // radius mode: parcel refs already examined by earlier calls (pagination)
  // ---- richer listing clues (all optional; they only ever nudge the ranking, never filter) ----
  heatingFuel?: string; // "gas" | "electricity" | "gasoil" | "biomass" | "solar" | "geothermal" (also es/ca words), compared with the ICAEN energy-system clues
  hasElevator?: boolean;
  hasTerrace?: boolean;
  isDuplex?: boolean;
  groundFloorShop?: string; // "bakery", "pharmacy", "forn", "farmàcia"...: a business on the ground floor of the building
  description?: string; // free listing text: walking-time / proximity clues ("2 min from Verdaguer") are parsed from it
  poiConstraints?: PoiConstraint[]; // explicit distance constraints (same shape the text parser produces)
  avoidTouristFlats?: boolean; // down-rank buildings with registered tourist flats (default false: reported, never scored)
  // ---- cross-portal matching, portal page data, views ----
  priceEur?: number;
  rooms?: number;
  bathrooms?: number;
  agencyName?: string;
  photoHashes?: string[]; // 16-hex dHash of the listing's photos
  crossPortalListings?: PortalListing[]; // candidate duplicates gathered by the caller
  fetchListingPages?: boolean; // opt-in: read public metadata / photos of the duplicate URLs
  orientation?: string; // "south", "SE", "sur"… (also parsed from description)
  communityFeeEur?: number; // monthly gastos de comunidad
  portalMetadata?: PortalMetadata;
  /**
   * How the portal placed the map pin, when known: "exact" = at the address itself (Idealista with the address shown, Habitaclia
   * new developments), "jittered" = moved by a random offset (Habitaclia hides the address that way). Unknown: neither is assumed.
   */
  pinKind?: PinKind;
  widenSnappedPin?: boolean; // radius mode: enlarge the default radius when the pin looks snapped (MCP / CLI: on)
  /** New-build / full-rehabilitation listing ("obra nueva"): plots with no building and non-residential parcels are surfaced, the year pre-filter is off. */
  newBuild?: boolean;
  /** What the listing offers. A certificate issued for the same purpose (motiu_de_la_certificacio) is weak support. */
  operation?: "sale" | "rent";
  /** ISO date the listing was published (yyyy-mm-dd). A certificate registered shortly before it is weak support. Default: today. */
  listedDate?: string;
}

/** Which listing facts a certificate / parcel agreed or disagreed with (drives `confidence`). */
export interface Signals {
  kwh?: "exact" | "close" | "miss";
  co2?: "exact" | "close" | "miss";
  letter?: "match" | "miss";
  area?: "fits" | "close" | "miss";
  floor?: "match" | "near" | "miss";
  year?: "exact" | "close" | "miss";
  heating?: "match" | "miss";
  /** Certificate registered ≤ 180 days ("fresh") or ≤ 365 days ("recent") before the listing date. */
  recency?: "fresh" | "recent";
  /** The certificate was issued for the listing's operation (sale / rental). Only ever positive: a rental certificate stays valid for a later sale. */
  reason?: "match";
  /** Built m² of the exact Cadastre unit the certificate belongs to (joined by the 20-character reference) vs the listing's built m². */
  unitM2?: "fits" | "close" | "miss";
  /** Radius mode: where the building sits inside the search circle (thirds of the radius). Neutral until fitted. */
  distance?: "near" | "mid" | "far";
  // Cadastre-derived (parcel level)
  floorExists?: "yes" | "no" | "unknown";
  m2OnFloor?: "fits" | "close" | "miss" | "unknown";
}

export type Confidence = "high" | "medium" | "low";

export interface CandidateCert {
  cert: EnergyCert;
  /** Built m² of the Cadastre unit this certificate belongs to (radius mode, when the unit list was read). */
  unitBuiltM2?: number;
  number: string;
  score: number;
  reasons: string[];
  signals?: Signals;
}

export interface CandidateBuilding {
  number: string;
  address?: string; // street + number, when known
  parcelRef?: string;
  postalCode?: string;
  bestScore: number;
  score?: number; // alias of bestScore (radius mode)
  confidence?: Confidence;
  confidenceWhy?: string;
  reasons?: string[]; // merged ICAEN + Cadastre reasons
  distanceM?: number; // from the listing's map pin, radius mode only
  source?: "icaen" | "cadastre" | "icaen+cadastre";
  cadastre?: Record<string, unknown>; // parcel facts used for scoring (radius mode)
  matches: CandidateCert[];
  energyDeviation?: number; // distance of the best certificate's kWh/CO₂ from the listing (tie-break only; 0 = identical)
  cadastreYear?: number; // filled for the top candidates by the cross-check
  yearFlags?: string[]; // ICAEN years that disagree with the Cadastre
  facadePhoto?: string; // direct image URL
  cadastreLink?: string; // Sede page
  lat?: number; // building position (Cadastre address point > Cadastre footprint > ICAEN pin)
  lon?: number;
  signals?: Signals; // certificate + Cadastre agreement flags behind `confidence` and the likelihood ratios
  rarity?: { count: number; scope: string }; // set when the kWh+CO₂ fingerprint matches ≤ 3 buildings
  extraEvidence?: Evidence[]; // likelihood ratios from open-data enrichment (POI, HUT, shop, ...)
  evidence?: Evidence[]; // all likelihood ratios behind logOdds
  logOdds?: number; // Σ ln(LR) of the evidence
  probability?: number; // softmax of logOdds over the returned candidates (kept for compatibility; same value as relativeShare)
  relativeShare?: number; // share among the returned candidates only — NOT an absolute certainty
  /** Probability that this is the listing's building, counting unexamined buildings and "none of these" (see calibration). */
  absoluteShare?: number;
  addresses?: string[]; // every known form of this building's address (corner buildings have two streets)
  cadastreAddresses?: string[];
  icaenAddresses?: string[];
  addressPoint?: { lat: number; lon: number; portal: string; street?: string; verified: boolean };
  touristFlats?: { count: number; share?: number; registrations?: string[] };
  groundFloor?: { activities: string[]; match?: string };
  ite?: { registered: boolean; codes: string[]; note: string };
  elevator?: { likelihood: string };
  poi?: { place?: string; claimed: string; distanceM?: number; verdict?: string }[];
}

// ---------- normalisation ----------
export const deaccent = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "");

const STREET_STOP = new Set([
  "carrer", "calle", "c", "cl", "c/", "avinguda", "avenida", "av", "avda", "passeig", "paseo", "pg", "pl",
  "placa", "plaza", "rambla", "ronda", "via", "travessera", "travesera", "passatge", "pasaje", "ptge", "cami", "camino",
  "de", "del", "dels", "la", "les", "el", "els", "los", "las", "l", "d", "i", "y",
]);

/** Distinctive tokens of a street name, de-accented, uppercase. */
export function streetTokens(street: string): string[] {
  return deaccent(street)
    .toLowerCase()
    .replace(/[’'`.,/]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length > 1 && !STREET_STOP.has(t))
    .map((t) => t.toUpperCase());
}

/** SoQL LIKE pattern tolerant to accents: every vowel becomes "_" (one-char wildcard). */
export function accentTolerant(token: string): string {
  return token.replace(/[AEIOU]/g, "_");
}

export const ORDINALS: Record<string, string> = {
  primero: "1", primer: "1", primera: "1", segundo: "2", segunda: "2", segon: "2", segona: "2", tercero: "3", tercer: "3", tercera: "3",
  cuarto: "4", cuarta: "4", quart: "4", quarta: "4", quinto: "5", cinque: "5", cinquè: "5", cinquena: "5", quinta: "5",
  sexto: "6", sise: "6", sisè: "6", sisena: "6", sexta: "6", septimo: "7", septima: "7", setimo: "7", setima: "7", sete: "7", setè: "7", setena: "7",
  octavo: "8", octava: "8", vuite: "8", vuitè: "8", vuitena: "8", noveno: "9", novena: "9", nove: "9", novè: "9",
  decimo: "10", decima: "10", dese: "10", desè: "10", desena: "10",
};
const ORDINALS_PLAIN: Record<string, string> = Object.fromEntries(Object.entries(ORDINALS).map(([k, v]) => [deaccent(k), v]));

/**
 * Normalise Spanish/Catalan/English floor names to a code: "0","1",.. or EN (entresuelo/entresòl/mezzanine), PR (principal),
 * AT (ático/àtic/penthouse), SA (sobreático/sobreàtic), "-1" (sótano/soterrani). Also reads "planta 3", "3ª planta", "1r", "2n",
 * "3r 2a" (floor + door -> floor), "3rd floor", "bajos"/"baixos"/"planta baja"/"ground floor" (= "0").
 */
export function floorCode(raw?: string): string | undefined {
  if (!raw) return undefined;
  let s = deaccent(raw).toLowerCase().replace(/[ºª°.]/g, "").replace(/\s+/g, " ").trim();
  if (!s) return undefined;
  s = s.replace(/^(planta|piso|pis|floor|level)\s+/, "").replace(/\s+(planta|piso|pis|floor)$/, "").trim();
  if (/^(bj|bx|b|pb|bajo|bajos|baixos|baixo|baix|baixa|baja|planta baja|ground( floor)?|ground|0|00|p0)$/.test(s)) return "0";
  if (/^(en|ent|entl|entlo|entresuelo|entresol|mezzanine|mezanine|entreplanta)$/.test(s)) return "EN";
  if (/^(pr|pral|ppal|principal)$/.test(s)) return "PR";
  if (/^(sa|sobreatico|sobreatic|sobreatico duplex)$/.test(s)) return "SA";
  if (/^(at|atico|atic|penthouse|ph)$/.test(s)) return "AT";
  if (/^(st|ss|sot|sotano|semisotano|soterrani|semisoterrani|basement|-1|s1)$/.test(s)) return "-1";
  const word = s.split(" ")[0];
  if (ORDINALS_PLAIN[s]) return ORDINALS_PLAIN[s];
  if (ORDINALS_PLAIN[word] && s.split(" ").length <= 2) return ORDINALS_PLAIN[word];
  const m = s.match(/^0*(\d{1,2})(?:\s*(?:st|nd|rd|th|er|r|n|a|e|o|r|t|e|\u00e8))?(?:\b|$)/);
  return m ? String(Number(m[1])) : s.toUpperCase();
}

// Order used for "±1 floor": Spanish listings often renumber the low floors
// (bajo / entresuelo / principal / 1º), so a one-step mismatch there is likely the same flat.
const FLOOR_SEQ = ["-1", "0", "EN", "PR", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15", "AT", "SA"];
const CONFUSABLE = new Set(["0", "EN", "PR", "1", "2"]);

export function floorPoints(listing?: string, cert?: string, opts: { duplex?: boolean } = {}): { pts: number; why?: string } {
  const lf = floorCode(listing);
  const cf = floorCode(cert);
  if (!lf || !cf) return { pts: 0 };
  if (lf === cf) return { pts: 15, why: `floor ${cert}` };
  const a = FLOOR_SEQ.indexOf(lf);
  const b = FLOOR_SEQ.indexOf(cf);
  // A duplex is registered under one of its two floors: the listing may quote the other one.
  if (opts.duplex && a >= 0 && b >= 0 && Math.abs(a - b) === 1) return { pts: 7, why: `floor ${cert} (±1, duplex spans two floors)` };
  if (a >= 0 && b >= 0 && Math.abs(a - b) === 1 && (CONFUSABLE.has(lf) || CONFUSABLE.has(cf)))
    return { pts: 7, why: `floor ${cert} (±1, low-floor naming)` };
  return { pts: -8 };
}

// ---------- scoring (pure, deterministic) ----------
/** A letter, year or size that many certificates nearby share says less than a rare one: match points are scaled by rarity. */
export const TF_ADJUST = true;
export const TF_CLAMP: [number, number] = [0.5, 2];
/** Two certificate areas within this share of each other count as "the same size" for its frequency. */
export const TF_AREA_BAND = 0.05;
/** Under this many certificates a frequency is mostly chance, so nothing is scaled. */
export const TF_MIN_CERTS = 20;

type TfKind = "letter" | "year" | "area";
/** How common each value is among the certificates searched, and the typical (median) frequency to compare with. */
export type TfStats = Record<TfKind, { freq: (v: string | number) => number; median: number }>;

export function computeTf(certs: EnergyCert[]): TfStats | undefined {
  if (certs.length < TF_MIN_CERTS) return undefined;
  const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor((s.length - 1) / 2)] : 1; };
  const exact = (values: (string | number)[]) => {
    const n = new Map<string | number, number>();
    for (const v of values) n.set(v, (n.get(v) ?? 0) + 1);
    const freq = (v: string | number) => Math.max(1, n.get(v) ?? 0) / Math.max(1, values.length);
    return { freq, median: median(values.map(freq)) };
  };
  const areas = certs.map((c) => c.areaM2).filter((a): a is number => !!a);
  const areaFreq = (v: string | number) => Math.max(1, areas.filter((a) => Math.abs(a - Number(v)) <= TF_AREA_BAND * Number(v)).length) / Math.max(1, areas.length);
  return {
    letter: exact(certs.flatMap((c) => (c.energyLetter ? [c.energyLetter.toUpperCase()] : []))),
    year: exact(certs.flatMap((c) => (c.yearBuilt ? [c.yearBuilt] : []))),
    area: { freq: areaFreq, median: median(areas.map(areaFreq)) },
  };
}

/** `pts` scaled by log(1/frequency) / log(1/median frequency), clamped. Penalties are not scaled. Pure. */
export function tfScale(pts: number, tf: TfStats | undefined, kind: TfKind, value: string | number | undefined): number {
  if (!tf || pts <= 0 || value === undefined) return pts;
  const { freq, median } = tf[kind];
  if (median >= 1) return pts;
  const w = Math.log(1 / freq(value)) / Math.log(1 / median);
  return Math.round(pts * Math.min(TF_CLAMP[1], Math.max(TF_CLAMP[0], w)) * 10) / 10;
}

/** The listing's year is exactly the building's: listings copy it from the Cadastre far more often than they land on it by chance. */
export const YEAR_EXACT_POINTS = 30;
export const yearPoints = (listing: number | undefined, year: number | undefined, src: string) => {
  if (!listing || !year) return { pts: 0 as number, reasons: [] as string[], sig: undefined as Signals["year"] };
  const d = Math.abs(year - listing);
  if (d === 0) return { pts: YEAR_EXACT_POINTS, reasons: [`${src} ${year}`], sig: "exact" as const };
  // smooth decay: listings often drift 2–5 years from the Cadastre. 4–5 years is weak support, not a miss.
  if (d <= 3) return { pts: 8 - d, reasons: [`${src} ${year} (±3)`], sig: "close" as const };
  if (d <= 5) return { pts: 11 - 2 * d, reasons: [`${src} ${year} (±5)`], sig: undefined as Signals["year"] };
  return { pts: -5, reasons: [] as string[], sig: "miss" as const };
};

// ---------- area matching ----------
/** Usable (útil) area the listing claims, when known: explicit usable_m2, or area_m2 flagged as useful. */
export const usableArea = (f: ListingFacts) => f.usableM2 ?? (f.areaType === "useful" ? f.areaM2 : undefined);
/** Built (construida) area the listing claims, when known. */
export const builtArea = (f: ListingFacts) => (f.areaType === "useful" ? undefined : f.areaM2);

/** Typical usable/built ratio of Barcelona flats is ≈0.85–0.95 (e.g. 91/98 = 0.93). */
const BUILT_TO_USABLE_TIGHT: [number, number] = [0.88, 1.03];
const BUILT_TO_USABLE_WIDE: [number, number] = [0.75, 1.1];

/**
 * ICAEN certificate area (≈ usable) vs the listing. Pure.
 *  - usable known (usable_m2, or area_type "useful"): ±5 % = "fits" (+25), ±10 % = "close" (+10), else miss.
 *  - only the built area known: a certificate within 0.88–1.03× the built m² is a "fits" (+20); the wide built→usable band
 *    (0.75–1.10×) is only a weak "close" (+5, reason says so) — a 75 m² flat must not tie with a 95–100 m² flat for 98 m² built.
 */
/**
 * A certificate whose usable m² differs from the listing's: most buildings hold certificates of other flats, so it says nothing
 * about the building (measured on Habitaclia train: as common on the true building as on the others).
 */
export const USABLE_MISS_POINTS = 0;
export function areaPoints(f: ListingFacts, certArea?: number): { pts: number; why: string; sig: NonNullable<Signals["area"]> } | undefined {
  if (!certArea) return undefined;
  const usable = usableArea(f);
  if (usable) {
    const d = Math.abs(certArea - usable) / usable;
    if (d <= 0.05) return { pts: 25, why: `usable area ${certArea} m² matches ${usable} m² (±5%)`, sig: "fits" };
    if (d <= 0.1) return { pts: 10, why: `usable area ${certArea} m² close to ${usable} m² (±10%)`, sig: "close" };
    return { pts: USABLE_MISS_POINTS, why: `usable area ${certArea} m² vs ${usable} m²`, sig: "miss" };
  }
  const built = builtArea(f);
  if (!built) return undefined;
  const r = certArea / built;
  if (r >= BUILT_TO_USABLE_TIGHT[0] && r <= BUILT_TO_USABLE_TIGHT[1]) return { pts: 20, why: `area ${certArea} m² fits ${built} m² built`, sig: "fits" };
  if (r >= BUILT_TO_USABLE_WIDE[0] && r <= BUILT_TO_USABLE_WIDE[1])
    return { pts: 5, why: `area ${certArea} m² only roughly fits ${built} m² built (wide built→usable fallback)`, sig: "close" };
  return { pts: -10, why: `area ${certArea} m² vs ${built} m² built`, sig: "miss" };
}

/**
 * How far a certificate's kWh/m² and CO₂ are from the listing's figures, in units of the search tolerance (0 = identical).
 * Used only to break ties between buildings with the same score (several certificates can all be "exact" within ±0.05).
 */
export function energyDeviation(c: EnergyCert, f: ListingFacts): number {
  const part = (a: number | undefined, b: number | undefined) => (a === undefined || b === undefined ? 0 : Math.abs(a - b) / Math.max(0.05, Math.abs(b) * 0.02));
  return Math.round((part(c.energyKwhM2, f.energyKwhM2) + part(c.co2KgM2, f.co2KgM2)) * 1000) / 1000;
}

/** Does the certificate's stated reason (ca / es: "Lloguer", "Compra-venda", "Alquiler", "Venta") agree with the listing's operation? Pure. */
export function reasonMatches(reason: string | undefined, operation: ListingFacts["operation"]): boolean {
  if (!reason || !operation) return false;
  const r = deaccent(reason).toLowerCase();
  return operation === "rent" ? /lloguer|alquiler|arrendament|rent/.test(r) : /venda|venta|compra|sale/.test(r);
}

/** Points for the certified unit's own built m² (from the Cadastre unit list) against the listing's built m². */
export const UNIT_M2_POINTS = { fits: 8, close: 3, miss: -6 } as const;
/**
 * The certificate's 20-character reference names one Cadastre unit; that unit's built m² is compared with the listing's built m²
 * (same bands as the per-floor check: ±12 % fits, −22 % … +25 % close). Undefined without a built area or a matching unit. Pure.
 */
export function unitM2Signal(f: ListingFacts, unitBuiltM2: number | undefined): Signals["unitM2"] {
  const built = builtArea(f);
  if (!built || !unitBuiltM2) return undefined;
  const r = unitBuiltM2 / built;
  return r >= 0.88 && r <= 1.12 ? "fits" : r >= 0.78 && r <= 1.25 ? "close" : "miss";
}

export const RECENCY_FRESH_DAYS = 180;
export const RECENCY_RECENT_DAYS = 365;
/** Clock used when the listing date is unknown (replaceable in tests). */
export const clock = { now: () => Date.now() };

/**
 * A flat put on sale needs a valid certificate, so one registered shortly before the listing is weak support (+4 within 180 days,
 * +2 within a year). Never counted for a certificate of another floor or of a clearly different size. Pure given the clock.
 */
export function recencyPoints(c: EnergyCert, f: ListingFacts, s: Signals): { pts: number; sig?: Signals["recency"]; why?: string } {
  if (s.floor === "miss" || s.area === "miss") return { pts: 0 };
  const days = daysBeforeListing(c.registeredAt, f.listedDate, clock.now());
  if (days === undefined || days < -30) return { pts: 0 };
  const when = `certificate registered ${c.registeredAt}`;
  if (days <= RECENCY_FRESH_DAYS) return { pts: 4, sig: "fresh", why: `${when} (${Math.max(0, days)} days before the ${f.listedDate ? "listing" : "search"})` };
  if (days <= RECENCY_RECENT_DAYS) return { pts: 2, sig: "recent", why: `${when} (within a year of the ${f.listedDate ? "listing" : "search"})` };
  return { pts: 0 };
}

/** Scores are points with one decimal: keeps IEEE-754 artifacts (64.10000000000001) out of the output and out of tie checks. */
export const roundScore = (n: number) => Math.round(n * 10) / 10;

export function scoreCert(c: EnergyCert, f: ListingFacts, yearOverride?: number): { score: number; reasons: string[]; signals: Signals } {
  let score = 0;
  const cost = (points: number) => (f.unregisteredEnergy ? 0 : points);
  const truncated = (listed: number, cert: number) => Number.isInteger(listed) && Math.abs(cert - listed) < 1;
  const reasons: string[] = [];
  const signals: Signals = {};

  if (f.energyKwhM2 !== undefined && c.energyKwhM2 !== undefined) {
    const d = Math.abs(c.energyKwhM2 - f.energyKwhM2);
    if (d <= 0.05) { score += 50; reasons.push(`kWh/m² exact (${c.energyKwhM2})`); signals.kwh = "exact"; }
    else if (d / f.energyKwhM2 <= 0.02) { score += 30; reasons.push(`kWh/m² ±2% (${c.energyKwhM2})`); signals.kwh = "close"; }
    else { score -= truncated(f.energyKwhM2, c.energyKwhM2) ? 0 : cost(10); signals.kwh = "miss"; }
  }
  if (f.co2KgM2 !== undefined && c.co2KgM2 !== undefined) {
    const d = Math.abs(c.co2KgM2 - f.co2KgM2);
    if (d <= 0.05) { score += 25; reasons.push(`CO₂ exact (${c.co2KgM2})`); signals.co2 = "exact"; }
    else if (d / f.co2KgM2 <= 0.02) { score += 15; reasons.push(`CO₂ ±2%`); signals.co2 = "close"; }
    else { score -= truncated(f.co2KgM2, c.co2KgM2) ? 0 : cost(5); signals.co2 = "miss"; }
  }
  if (f.energyLetter && c.energyLetter) {
    if (c.energyLetter.toUpperCase() === f.energyLetter.toUpperCase()) { score += tfScale(10, f.tf, "letter", c.energyLetter.toUpperCase()); reasons.push(`letter ${c.energyLetter}`); signals.letter = "match"; }
    else { score -= cost(10); signals.letter = "miss"; }
  }
  // A whole-building certificate carries the building's area and no floor: neither can be held against one flat.
  const whole = isWholeBuildingCert(c);
  if (whole) reasons.push("whole-building certificate (its area and floor are not compared with the flat)");
  const ap = whole ? undefined : areaPoints(f, c.areaM2);
  if (ap) { score += tfScale(ap.pts, f.tf, "area", c.areaM2); reasons.push(ap.why); if (ap.sig) signals.area = ap.sig; }
  let fp = whole ? { pts: 0 } as ReturnType<typeof floorPoints> : floorPoints(f.floor, c.floor, { duplex: f.isDuplex });
  if (f.altFloor && !whole) {
    // Listing text and floor parameter disagree: a certificate for the text's floor counts as a near (not exact) match.
    const alt = floorPoints(f.altFloor, c.floor, { duplex: f.isDuplex });
    if (alt.pts === 15 && fp.pts < 7) fp = { pts: 7, why: `floor ${c.floor} (the description's floor, not the floor parameter ${f.floor})` };
    else if (alt.pts > 0 && fp.pts < 0) fp = { pts: 0 };
  }
  score += fp.pts;
  if (fp.why) reasons.push(fp.why);
  if (fp.pts === 15) signals.floor = "match";
  else if (fp.pts === 7) signals.floor = "near";
  else if (fp.pts < 0) signals.floor = "miss";
  const yp = yearPoints(f.yearBuilt, yearOverride ?? c.yearBuilt, yearOverride ? "Cadastre year" : "year");
  score += tfScale(yp.pts, f.tf, "year", yearOverride ?? c.yearBuilt);
  reasons.push(...yp.reasons);
  if (yp.sig) signals.year = yp.sig;
  const hp = heatingPoints(f.heatingFuel, c);
  if (hp.pts) { score += hp.pts; signals.heating = hp.pts > 0 ? "match" : "miss"; if (hp.why) reasons.push(hp.why); }
  const rp = recencyPoints(c, f, signals);
  if (rp.pts) { score += rp.pts; signals.recency = rp.sig; reasons.push(rp.why!); }
  if (reasonMatches(c.reason, f.operation) && signals.floor !== "miss" && signals.area !== "miss") {
    score += 2; signals.reason = "match"; reasons.push(`certificate issued for ${f.operation === "rent" ? "rental" : "sale"} (${c.reason})`);
  }
  return { score: roundScore(score), reasons, signals };
}

// ---------- confidence (pure) ----------
const energyHit = (s?: "exact" | "close" | "miss") => s === "exact" || s === "close";

/**
 * Confidence rules (documented in the tool description):
 *  HIGH   – one certificate matches BOTH kWh/m² and CO₂ exactly (±0.05), or (listing / certificate without CO₂) kWh/m²
 *           exactly together with area and floor. A ±2 % pair is HIGH only when it is the single building in the search
 *           scope matching both (see applyRarity). Downgraded to MEDIUM if the Cadastre says the claimed floor does not
 *           exist in the building.
 *  MEDIUM – also: both kWh/m² and CO₂ within ±2 % (not both exact).
 *  MEDIUM – a certificate matches kWh/m² or CO₂ (±2 %) plus at least one more fact (area, floor, year, Cadastre
 *           floor exists); or, with no usable energy figure in the listing, a certificate agrees on area + floor +
 *           (year or letter); or a parcel-only candidate whose Cadastre year is within ±3, whose claimed floor
 *           exists and whose flats on that floor have a fitting m².
 *  LOW    – everything else (e.g. only the year fits, the energy figures contradict, or the Cadastre shows the claimed
 *           floor does not exist and kWh/CO₂ do not both match).
 */
export function confidenceFor(cert: Signals | undefined, parcel: Signals | undefined, f: ListingFacts): { confidence: Confidence; why: string } {
  const c = cert ?? {};
  const p = parcel ?? {};
  const floorGone = p.floorExists === "no";
  if (cert) {
    const both = energyHit(c.kwh) && energyHit(c.co2);
    const bothExact = c.kwh === "exact" && c.co2 === "exact";
    const exactKwhAreaFloor = c.kwh === "exact" && c.co2 === undefined && c.area === "fits" && c.floor === "match";
    if (both || exactKwhAreaFloor) {
      const near = both && !bothExact;
      const nearWhy = "kWh/m² and CO₂ are a ±2% near-match on the same certificate, not an exact match";
      if (floorGone) return { confidence: "medium", why: `${near ? nearWhy : "energy figures match"} but the Cadastre shows no such floor in this building` };
      if (near) return { confidence: "medium", why: nearWhy };
      return { confidence: "high", why: bothExact ? "kWh/m² and CO₂ both match the same certificate exactly" : "exact kWh/m² + area + floor match the same certificate" };
    }
    const energy = energyHit(c.kwh) || energyHit(c.co2);
    const others = [c.area === "fits" || c.area === "close", c.floor === "match" || c.floor === "near", c.year === "exact" || c.year === "close", p.floorExists === "yes"].filter(Boolean).length;
    if (energy && others >= 1 && !floorGone) return { confidence: "medium", why: "energy figure matches plus another listing fact" };
    if (energy && floorGone) return { confidence: "low", why: "energy figure matches but the Cadastre shows no such floor in this building" };
    const noEnergyInput = f.energyKwhM2 === undefined && f.co2KgM2 === undefined;
    if (noEnergyInput && c.area === "fits" && c.floor === "match" && (c.year === "exact" || c.year === "close" || c.letter === "match"))
      return { confidence: "medium", why: "area, floor and year/letter agree (no kWh/CO₂ given in the listing)" };
  }
  if ((p.year === "exact" || p.year === "close" || c.year === "exact" || c.year === "close") && p.floorExists === "yes" && p.m2OnFloor === "fits")
    return { confidence: "medium", why: "Cadastre year, claimed floor and typical flat size on that floor all fit" };
  return { confidence: "low", why: cert ? "only weak or conflicting matches" : "building fits on Cadastre structure only; no energy certificate matched" };
}

export function houseNumber(c: EnergyCert): string {
  const m = (c.address ?? "").match(/(\d+[A-Z]?)\s*$/i);
  return m ? m[1].toUpperCase() : "?";
}

/** Normalise a house number for comparison: "12 b" -> "12B". */
export const normNumber = (n: string | number) => String(n).replace(/[\s.,ºª-]/g, "").toUpperCase();

/** True if `n` passes number_from/number_to and is not in exclude_numbers. */
export function numberAllowed(n: string | undefined, f: ListingFacts): boolean {
  if (n && n !== "?" && f.excludeNumbers?.some((x) => normNumber(x) === normNumber(n))) return false;
  const v = n ? parseInt(n, 10) : NaN;
  if (Number.isNaN(v)) return f.numberFrom === undefined && f.numberTo === undefined;
  return (f.numberFrom === undefined || v >= f.numberFrom) && (f.numberTo === undefined || v <= f.numberTo);
}

/** Add (or replace, by signal name) one piece of open-data / rarity evidence on a candidate. */
export function setExtraEvidence(b: CandidateBuilding, e: Evidence) {
  b.extraEvidence = [...(b.extraEvidence ?? []).filter((x) => x.signal !== e.signal), e];
}

/** Mean ICAEN pin of a building's certificates (certificates of one building share nearly the same point). */
function centroid(list: CandidateCert[]): { lat?: number; lon?: number } {
  const pts = list.map((m) => m.cert).filter((c) => c.lat !== undefined && c.lon !== undefined);
  if (!pts.length) return {};
  return { lat: +(pts.reduce((a, c) => a + c.lat!, 0) / pts.length).toFixed(6), lon: +(pts.reduce((a, c) => a + c.lon!, 0) / pts.length).toFixed(6) };
}

export function rank(certs: EnergyCert[], f: ListingFacts, topBuildings = 10): CandidateBuilding[] {
  const scored: CandidateCert[] = latestPerUnit(certs
    .map((cert) => ({ cert, number: houseNumber(cert), ...scoreCert(cert, f) }))
    .filter((c) => numberAllowed(c.number, f)));

  const byBuilding = new Map<string, CandidateCert[]>();
  for (const c of scored) {
    // Without a street filter (value-only search) house numbers from different streets must not merge.
    const key = c.cert.cadastralRef?.slice(0, 14) || (f.street ? `#${c.number}` : `#${c.cert.address ?? c.number}`);
    byBuilding.set(key, [...(byBuilding.get(key) ?? []), c]);
  }
  const buildings: CandidateBuilding[] = [...byBuilding.entries()].map(([key, list]) => {
    // deterministic order: score desc, then certificate id asc
    list.sort((a, b) => b.score - a.score || (a.cert.id ?? "").localeCompare(b.cert.id ?? ""));
    const parcelRef = key.startsWith("#") ? undefined : key;
    const conf = confidenceFor(list[0].signals, undefined, f);
    const ds = list.map((m) => m.cert.distanceM).filter((d): d is number => d !== undefined);
    return {
      number: list[0].number,
      address: list[0].cert.address,
      parcelRef,
      postalCode: list[0].cert.postalCode,
      bestScore: list[0].score,
      score: list[0].score,
      confidence: conf.confidence,
      confidenceWhy: conf.why,
      reasons: list[0].reasons,
      signals: list[0].signals,
      energyDeviation: energyDeviation(list[0].cert, f),
      icaenAddresses: mergeAddresses(list.map((m) => m.cert.address)),
      ...centroid(list),
      ...(ds.length ? { distanceM: Math.min(...ds) } : {}),
      source: "icaen",
      matches: list.slice(0, 3),
      _all: list,
      facadePhoto: parcelRef ? facadePhotoUrl(parcelRef) : undefined,
      cadastreLink: parcelRef ? sedeUrl(parcelRef) : undefined,
    } as CandidateBuilding & { _all: CandidateCert[] };
  });
  sortBuildings(buildings);
  return buildings.slice(0, topBuildings);
}

/** score desc, then closest kWh/CO₂ figures, then house number (deterministic). */
export const compareBuildings = (a: CandidateBuilding, b: CandidateBuilding) =>
  b.bestScore - a.bestScore || (a.energyDeviation ?? 0) - (b.energyDeviation ?? 0) || a.number.localeCompare(b.number, "en", { numeric: true });
const sortBuildings = (bs: CandidateBuilding[]) => bs.sort(compareBuildings);

/**
 * Re-score the top `n` buildings using the Cadastre year instead of the ICAEN year
 * (ICAEN years are sometimes wrong, e.g. a renovation year). Pure given `years`.
 */
export function applyCadastreYears(
  buildings: CandidateBuilding[],
  f: ListingFacts,
  years: Map<string, number | undefined>,
): CandidateBuilding[] {
  for (const b of buildings) {
    if (!b.parcelRef || !years.has(b.parcelRef)) continue;
    const y = years.get(b.parcelRef);
    b.cadastreYear = y;
    if (!y) continue;
    const all = (b as CandidateBuilding & { _all?: CandidateCert[] })._all ?? b.matches;
    const flags = new Set<string>();
    for (const m of all) {
      if (m.cert.yearBuilt && Math.abs(m.cert.yearBuilt - y) > 3) flags.add(`ICAEN says ${m.cert.yearBuilt}, Cadastre says ${y}`);
      const s = scoreCert(m.cert, f, y);
      m.score = s.score;
      m.reasons = s.reasons;
      m.signals = s.signals;
    }
    all.sort((p, q) => q.score - p.score || (p.cert.id ?? "").localeCompare(q.cert.id ?? ""));
    b.matches = all.slice(0, 3);
    b.bestScore = all[0]?.score ?? b.bestScore;
    b.score = b.bestScore;
    if (all[0]) {
      const conf = confidenceFor(all[0].signals, undefined, f);
      b.confidence = conf.confidence;
      b.confidenceWhy = conf.why;
      b.reasons = all[0].reasons;
      b.signals = all[0].signals;
      b.energyDeviation = energyDeviation(all[0].cert, f);
    }
    if (flags.size) b.yearFlags = [...flags].slice(0, 3);
  }
  return sortBuildings(buildings);
}

// ---------- rarity of the kWh + CO₂ fingerprint ----------
export const RARITY_UNIQUE_BONUS = 30;
export const RARITY_FEW_BONUS = 10;

export interface Rarity {
  keys: Set<string>; // buildings (parcel ref, or "#address") with a certificate matching BOTH kWh/m² and CO₂
  count: number;
  scope: string; // "Barcelona", "08029", "a 150 m radius", "Carrer de Pallars"
}

/** Key identifying a building in rarity bookkeeping: 14-char parcel ref, else "#address". */
export const rarityKey = (cert: { cadastralRef?: string; address?: string }) => cert.cadastralRef?.slice(0, 14) || `#${cert.address ?? "?"}`;

/**
 * How many distinct buildings in `certs` (the whole search scope) have a certificate matching the listing's kWh/m²
 * AND CO₂ (each exact or ±2 %)? Only defined when the listing gives both figures. Pure.
 */
export function computeRarity(certs: EnergyCert[], f: ListingFacts, scope: string): Rarity | undefined {
  if (f.energyKwhM2 === undefined || f.co2KgM2 === undefined) return undefined;
  const keys = new Set<string>();
  for (const c of certs) {
    if (!numberAllowed(houseNumber(c), f)) continue;
    const s = scoreCert(c, { energyKwhM2: f.energyKwhM2, co2KgM2: f.co2KgM2 }).signals;
    if (energyHit(s.kwh) && energyHit(s.co2)) keys.add(rarityKey(c));
  }
  return keys.size ? { keys, count: keys.size, scope } : undefined;
}

/** Human label of the search scope for rarity notes ("in Barcelona", "in 08029", ...). */
export function rarityScope(f: ListingFacts, mode: "value" | "street" | "radius"): string {
  if (mode === "radius") return `a ${f.radiusM ?? DEFAULT_RADIUS_M} m radius`;
  const pcs = (f.postalCode ?? "").split(/[,\s]+/).map((p) => p.replace(/\D/g, "")).filter((p) => p.length === 5);
  if (pcs.length) return pcs.join(", ");
  if (mode === "street" && f.street) return f.street;
  return f.municipality?.trim() || "Barcelona";
}

/**
 * Add the rarity bonus/note to buildings whose certificate matches kWh+CO₂. A unique fingerprint (1 building in scope) is
 * +30, and confidence "high" when a certificate matches both exactly — unless the Cadastre shows the claimed floor does not exist. 2–3 buildings: +10 and a note.
 * Mutates and re-sorts `buildings`. Call AFTER Cadastre re-scoring (which rebuilds scores/reasons).
 */
export function applyRarity(buildings: CandidateBuilding[], rarity: Rarity | undefined): CandidateBuilding[] {
  if (!rarity) return buildings;
  for (const b of buildings) {
    const key = b.parcelRef ?? `#${b.address ?? "?"}`;
    if (!rarity.keys.has(key)) continue;
    const reasons = b.reasons ?? [];
    if (rarity.count <= 3) {
      b.rarity = { count: rarity.count, scope: rarity.scope };
      setExtraEvidence(b, ev(rarity.count === 1 ? "unique kWh+CO₂ fingerprint" : `kWh+CO₂ fingerprint shared by ${rarity.count} buildings`, rarity.count === 1 ? LR_TABLE.rarityUnique : LR_TABLE.rarityFew));
    }
    if (rarity.count === 1) {
      b.bestScore += RARITY_UNIQUE_BONUS;
      reasons.push(`unique kWh+CO₂ fingerprint in ${rarity.scope}`);
      const floorGone = (b.cadastre as { claimedFloorExists?: string } | undefined)?.claimedFloorExists === "no";
      // `high` needs an exact certificate match: being the only building with a near (±2 %) pair is not one.
      const exact = ((b as CandidateBuilding & { _all?: CandidateCert[] })._all ?? b.matches).some((m) => m.signals?.kwh === "exact" && m.signals.co2 === "exact");
      if (!floorGone && exact) {
        b.confidence = "high";
        b.confidenceWhy = `unique kWh+CO₂ fingerprint: only 1 building in ${rarity.scope} matches both`;
      }
    } else if (rarity.count <= 3) {
      b.bestScore += RARITY_FEW_BONUS;
      reasons.push(`only ${rarity.count} buildings in ${rarity.scope} match kWh+CO₂`);
    } else continue;
    b.score = b.bestScore = roundScore(b.bestScore);
    b.reasons = reasons;
  }
  return sortBuildings(buildings);
}

/**
 * An exact kWh/m² + CO₂ pair identifies a building only if no other building in the search scope registered the same pair —
 * at the precision the listing shows it: portals drop decimals, so a whole-number figure stands for any certificate under one
 * unit away, and which of those happens to lie within ±0.05 says nothing. When two or more buildings share the pair, none of
 * them may stay `high`. Call after applyRarity. Mutates `buildings`.
 */
export function capSharedExactPair(buildings: CandidateBuilding[], certs: EnergyCert[], f: ListingFacts): CandidateBuilding[] {
  const { energyKwhM2: kwh, co2KgM2: co2 } = f;
  if (kwh === undefined || co2 === undefined) return buildings;
  // as close as the listing's own precision allows: 143.02 is not 142.99, but 143 stands for anything under one unit away
  const same = (listed: number, cert?: number) => {
    if (cert === undefined) return false;
    const d = Math.abs(cert - listed);
    if (Number.isInteger(listed)) return d < 1;
    return d <= (Math.abs(listed * 10 - Math.round(listed * 10)) < 1e-6 ? 0.0501 : 0.0051);
  };
  const keys = new Set(certs.filter((c) => same(kwh, c.energyKwhM2) && same(co2, c.co2KgM2) && numberAllowed(houseNumber(c), f)).map(rarityKey));
  if (keys.size < 2) return buildings;
  for (const b of buildings) {
    if (b.confidence !== "high" || !keys.has(b.parcelRef ?? `#${b.address ?? "?"}`)) continue;
    b.confidence = "medium";
    b.confidenceWhy = `${keys.size} buildings in the search scope have a certificate with these kWh/m² and CO₂ figures`;
  }
  return buildings;
}

// ---------- energy figures nobody has ----------
/**
 * Listing figures that match no certificate anywhere in the town are wrong (rounded, estimated, made up): scoring them
 * would only penalise every certificate. When no certificate in scope matches, ask ICAEN town-wide (one request) and
 * drop the figures if that finds nothing either. A failed or unaffordable check keeps them.
 */
export async function ignoreUnmatchedEnergy(f: ListingFacts, scopeCerts: EnergyCert[], budget: Budget, warnings: string[]): Promise<{ facts: ListingFacts; ignoredEnergy?: IgnoredEnergy }> {
  const { energyKwhM2: kwh, co2KgM2: co2 } = f;
  if ((kwh === undefined && co2 === undefined) || !scopeCerts.length) return { facts: f };
  const fits = (have: number | undefined, want: number | undefined) => want === undefined || (have !== undefined && Math.abs(have - want) <= valueTolerance(want));
  if (scopeCerts.some((c) => fits(c.energyKwhM2, kwh) && fits(c.co2KgM2, co2))) return { facts: f };
  if (budget.remaining <= 4) return { facts: f };
  // the pin may be outside Barcelona: take the town most certificates in scope belong to
  const towns = scopeCerts.map((c) => c.municipality).filter((t): t is string => !!t);
  const majority = [...towns].sort((a, b) => towns.filter((t) => t === b).length - towns.filter((t) => t === a).length)[0];
  const municipality = f.municipality?.trim() || majority || "Barcelona";
  try {
    const r = await certsByValue({ energyKwhM2: kwh, co2KgM2: co2, municipality }, { budget, pageSize: 50, maxPages: 1 });
    if (r.certs.length || r.truncated) return { facts: f };
  } catch {
    return { facts: f };
  }
  const ignoredEnergy: IgnoredEnergy = { ...(kwh !== undefined ? { energy_kwh_m2: kwh } : {}), ...(co2 !== undefined ? { co2_kg_m2: co2 } : {}), reason: `no ICAEN certificate in ${municipality} matches` };
  warnings.push(`No ICAEN certificate matched those energy figures (${describeEnergy(ignoredEnergy)}) anywhere in ${municipality} — they were ignored for scoring and filtering (rounded, estimated or not yet registered).`);
  return { facts: { ...f, energyKwhM2: undefined, co2KgM2: undefined }, ignoredEnergy };
}

// ---------- data fetch ----------
export function buildWhere(f: ListingFacts): string {
  if (!f.street) throw new Error("street is required for a street lookup");
  const toks = streetTokens(f.street);
  if (!toks.length) throw new Error(`Could not extract a street name from "${f.street}"`);
  const parts = [...(f.municipality ? [`upper(poblacio) like '${accentTolerant(deaccent(f.municipality).toUpperCase().replace(/'/g, "_"))}'`] : []), ...toks.map((t) => `upper(adre_a) like '%${accentTolerant(t)}%'`)];
  if (f.postalCode) {
    const pcs = f.postalCode.split(/[,\s]+/).map((p) => p.replace(/\D/g, "")).filter((p) => p.length === 5);
    if (pcs.length) parts.push(`codi_postal in (${pcs.map((p) => `'${p}'`).join(", ")})`);
  }
  return parts.join(" AND ");
}

export async function fetchStreetCerts(f: ListingFacts, max = 20000, budget?: Budget): Promise<EnergyCert[]> {
  const where = buildWhere(f);
  const out: EnergyCert[] = [];
  const page = 5000;
  for (let offset = 0; offset < max; offset += page) {
    const p = new URLSearchParams({ $where: where, $limit: String(page), $offset: String(offset), $order: "num_cas" });
    if (process.env.SOCRATA_APP_TOKEN) p.set("$$app_token", process.env.SOCRATA_APP_TOKEN);
    const rows = await getJson<Record<string, unknown>[]>(`${DATASET}?${p}`, 30000, budget);
    out.push(...rows.map(mapRow));
    if (rows.length < page) break;
  }
  // only residential rows
  return out.filter((c) => !c.use || /habitatge|vivienda|residencial/i.test(c.use));
}

export const DEFAULT_RADIUS_M = 150;
export const MAX_RADIUS_M = 300;

/**
 * Entry point. Street only -> ICAEN certificates on the street (original behaviour).
 * lat+lon (optionally with street) -> radius search over ICAEN certificates AND Cadastre parcels.
 * Every outbound request is charged to one Budget (default cap 45 < Cloudflare's 50 subrequests).
 */
export async function findListing(f: ListingFacts, topBuildings = 10, crossCheck = 5, budget: Budget = new Budget(SUBREQUEST_CAP), opts: { enrich?: boolean; rankBy?: RankBy } = {}) {
  const rankBy = opts.rankBy ?? rankByFromEnv();
  // Placeholder energy figures (999/99 …) are dropped before anything spends a request or a score on them.
  const placeholder = detectPlaceholderEnergy(f.energyKwhM2, f.co2KgM2);
  const cleaned: ListingFacts = {
    ...f,
    ...(placeholder?.energy_kwh_m2 !== undefined ? { energyKwhM2: undefined } : {}),
    ...(placeholder?.co2_kg_m2 !== undefined ? { co2KgM2: undefined } : {}),
    ...(f.excludeRefs ? { excludeRefs: normaliseRefs(f.excludeRefs) } : {}),
  };
  // Text clues the caller did not give explicitly: floor/elevator/terrace/duplex words in the description.
  const prep = await prepare(withTextClues(cleaned), budget);
  const facts = prep.facts;
  // never cut below 10 before the last step: a tie for first place must be visible even with top=1
  const wide = Math.max(topBuildings, prep.rerank ? WIDE_TOP : 10);
  const noLocation = !facts.certNumber?.trim() && !facts.street?.trim() && facts.lat === undefined && facts.lon === undefined;
  const nothingToSearch = !!placeholder && noLocation && facts.energyKwhM2 === undefined && facts.co2KgM2 === undefined;
  const r = nothingToSearch ? placeholderOnlyResult(facts, budget) : await findListingCore(facts, wide, crossCheck, budget, prep.reserve);
  if (placeholder) {
    const lead = nothingToSearch ? "No ICAEN certificate matched those energy figures, because they were not searched" : "Placeholder energy ignored";
    r.warnings.unshift(`${lead}: ${describeEnergy(placeholder)} — ${placeholder.reason}. It was not used for searching, scoring or filtering.${nothingToSearch ? " Real values may differ (rounded, estimated or not yet registered in ICAEN) — try a radius search (lat + lon + radius_m) or a street search instead." : ""}`);
  }
  const ignoredEnergy = mergeIgnored(placeholder, (r as { ignoredEnergy?: IgnoredEnergy }).ignoredEnergy);
  if (ignoredEnergy) Object.assign(r, { ignoredEnergy });
  if (facts.excludeRefs?.length && r.mode !== "radius" && r.mode !== "street+radius")
    r.warnings.push("exclude_refs only applies to radius searches (lat + lon): it was ignored.");
  r.query = publicQuery(r.query);
  const certNumber = r.mode === "cert_number";
  if (opts.enrich === false) {
    annotateBayes(r.candidates, { certNumber });
    return finish(Object.assign(r, { enrichment: emptyEnrichment() }), prep, budget, topBuildings, { certNumber, enrich: false, rankBy });
  }
  const enriched = await enrichListing(r, facts, budget, { certNumber, skipPoi: poiSkipList(facts.description, prep.places) });
  return finish(enriched, prep, budget, topBuildings, { certNumber, rankBy });
}

export type FindListingResult = Awaited<ReturnType<typeof findListing>>;

/** 14-character parcel refs from whatever the caller passed (14 or 20 characters, any case); others are dropped. */
export const normaliseRefs = (refs: string[]) => [...new Set(refs.map((r) => r.trim().toUpperCase().slice(0, 14)).filter((r) => /^[0-9A-Z]{14}$/.test(r)))];

/** The only input was a placeholder energy pair: nothing to search. */
const placeholderOnlyResult = (f: ListingFacts, budget: Budget) => ({
  query: f,
  mode: "value" as const,
  scope: rarityScope(f, "value"),
  certificatesMatched: 0,
  buildingsMatched: 0,
  parcelsVerified: 0,
  candidates: [] as CandidateBuilding[],
  warnings: [] as string[],
  subrequestsUsed: budget.used,
  subrequestBudget: budget.cap,
  note: "Nothing was searched.",
});

/** The echoed query without bulky caller payloads (duplicate listings, page data). */
function publicQuery(q: ListingFacts): ListingFacts {
  const { crossPortalListings, portalMetadata, photoHashes, widenSnappedPin, altFloor, tf, circleTightening, ...rest } = q;
  return rest;
}

async function findListingCore(f: ListingFacts, topBuildings: number, crossCheck: number, budget: Budget, reserve = 0) {
  const hasLat = f.lat !== undefined;
  const hasLon = f.lon !== undefined;
  if (hasLat !== hasLon) throw new Error("lat and lon must be given together");
  if (f.certNumber?.trim()) return findByCertNumber(f, topBuildings, budget);
  const hasValue = f.energyKwhM2 !== undefined || f.co2KgM2 !== undefined;
  if (!f.street?.trim() && !(hasLat && hasLon) && !hasValue)
    throw new Error("Provide street, lat + lon (the listing's approximate map pin), cert_number, or energy_kwh_m2 / co2_kg_m2");
  if (hasLat && hasLon) return findByRadius(f, topBuildings, budget, reserve);
  if (!f.street?.trim()) return findByValue({ ...f, municipality: f.municipality ?? "Barcelona" }, topBuildings, budget, reserve);
  return findByStreet({ ...f, municipality: f.municipality ?? "Barcelona" }, topBuildings, crossCheck, budget);
}

/** Longest diagonal (m) of the one WFS-BU request that replaces per-parcel year lookups (the WFS is slow on big boxes). */
export const STREET_WFS_MAX_DIAGONAL_M = 450;

/**
 * Cadastre build years for the top candidates. With coordinates, ONE WFS-BU bbox request covers all of them (bu:Building carries
 * dateOfConstruction); only parcels missing from it (or when the bbox is too wide / the WFS fails) fall back to per-parcel
 * Consulta_DNPRC calls, run with bounded concurrency. Every request is charged to the shared Budget.
 */
export async function cadastreYears(cands: CandidateBuilding[], budget: Budget, warnings: string[]): Promise<Map<string, number | undefined>> {
  const years = new Map<string, number | undefined>();
  const todo = cands.filter((b) => b.parcelRef);
  const pts = todo.filter((b) => b.lat !== undefined && b.lon !== undefined);
  if (pts.length >= 2) { // one bbox request only pays off for ≥ 2 parcels; a single parcel is one cheap Consulta_DNPRC call
    const lats = pts.map((b) => b.lat!), lons = pts.map((b) => b.lon!);
    const box = {
      south: Math.min(...lats), north: Math.max(...lats), west: Math.min(...lons), east: Math.max(...lons),
    };
    const pad = bboxAround((box.south + box.north) / 2, (box.west + box.east) / 2, 35);
    const wide = {
      south: box.south - (pad.north - pad.south) / 2, north: box.north + (pad.north - pad.south) / 2,
      west: box.west - (pad.east - pad.west) / 2, east: box.east + (pad.east - pad.west) / 2,
    };
    const diag = distanceM(wide.south, wide.west, wide.north, wide.east);
    if (diag <= STREET_WFS_MAX_DIAGONAL_M) {
      try {
        const feats = new Map((await fetchBuildings(wide, budget)).map((p) => [p.parcelRef, p]));
        for (const b of todo) {
          const y = feats.get(b.parcelRef!)?.year;
          if (y) years.set(b.parcelRef!, y);
        }
      } catch (e) {
        if (e instanceof BudgetExceededError) warnings.push(`Subrequest budget (${budget.cap}) reached: Cadastre bulk year lookup skipped.`);
        // any other failure: per-parcel fallback below
      }
    }
  }
  const rest = todo.filter((b) => !years.has(b.parcelRef!));
  let exhausted = false;
  await mapLimit(rest, CADASTRE_CONCURRENCY, async (b) => {
    if (exhausted) return;
    try {
      years.set(b.parcelRef!, await cadastreYear(b.parcelRef!, budget));
    } catch (e) {
      if (e instanceof BudgetExceededError) {
        if (!exhausted) warnings.push(`Subrequest budget (${budget.cap}) reached: Cadastre year cross-check skipped for the remaining candidates.`);
        exhausted = true;
      } else warnings.push(`Cadastre cross-check failed for ${b.parcelRef}: ${(e as Error).message}`);
    }
  });
  return years;
}

/** Most leading buildings whose unit lists are read to separate a tie. */
export const TIE_BREAK_MAX = 6;

/**
 * Street mode, two or more buildings tied for first place: read the Cadastre unit lists of the leaders and score whether the
 * claimed floor exists and has flats of the claimed size (same points as radius mode). Confidence is never raised by this.
 */
async function breakTies(ranked: CandidateBuilding[], f: ListingFacts, budget: Budget, warnings: string[]) {
  if (ranked.length < 2 || ranked[0].bestScore !== ranked[1].bestScore) return;
  if (!f.floor && !f.areaM2 && !f.usableM2) return;
  const leaders = ranked.slice(0, TIE_BREAK_MAX).filter((b) => b.parcelRef);
  await mapLimit(leaders, CADASTRE_CONCURRENCY, async (b) => {
    if (budget.remaining <= 4) return; // leave room for the tourist-flat check
    try {
      const base = await queryRef(b.parcelRef!, budget);
      const units = base.units.length ? base.units : base.list;
      if (!units.length) return;
      const an = analyseParcel(units, f);
      b.cadastreAddresses = cadastreAddressesOf(units);
      b.cadastre = { year: an.year, residentialFlats: an.residentialFlats, nonFlatUnitsExcluded: an.excludedUnits, residentialFloors: an.floors, claimedFloorExists: an.floorExists, claimedFloorFlatsM2: an.claimedFlatsM2, examined: true };
      b.signals = { ...b.signals, floorExists: an.floorExists, m2OnFloor: an.m2OnFloor };
      b.score = b.bestScore = roundScore(b.bestScore + an.points);
      b.reasons = [...new Set([...(b.reasons ?? []), ...an.reasons])];
      if (an.floorExists === "no" && b.confidence !== "low") {
        b.confidence = b.confidence === "high" ? "medium" : "low";
        b.confidenceWhy = `${b.confidenceWhy}; the Cadastre shows no such floor in this building`;
      }
    } catch (e) {
      if (!(e instanceof BudgetExceededError)) warnings.push(`Cadastre unit list for ${b.parcelRef} failed (tie not examined): ${(e as Error).message}`);
    }
  });
  ranked.sort(compareBuildings);
}

async function findByStreet(f: ListingFacts, topBuildings: number, crossCheck: number, budget: Budget) {
  const warnings: string[] = [];
  const certs = await fetchStreetCerts(f, 20000, budget);
  const checked = await ignoreUnmatchedEnergy(f, certs, budget, warnings);
  f = TF_ADJUST ? { ...checked.facts, tf: computeTf(certs) } : checked.facts;
  const streets = [...new Set(certs.map((c) => c.address?.replace(/\s*\d+[A-Z]?\s*$/i, "")))].slice(0, 10);
  const postcodes = [...new Set(certs.map((c) => c.postalCode).filter(Boolean))].sort();
  if (!f.postalCode && postcodes.length > 1)
    warnings.push(`Street spans postcodes ${postcodes.join(", ")} — pass postalCode to narrow it.`);

  // Rank wider than needed, cross-check the top few against the Cadastre, re-rank.
  let ranked = rank(certs, f, Math.max(topBuildings, crossCheck) * 2);
  const years = await cadastreYears(ranked.slice(0, crossCheck), budget, warnings);
  ranked = applyCadastreYears(ranked, f, years);
  const rarity = computeRarity(certs, f, rarityScope(f, "street"));
  ranked = applyRarity(ranked, rarity);
  capSharedExactPair(ranked, certs, f);
  await breakTies(ranked, f, budget, warnings);
  ranked = ranked.slice(0, topBuildings);
  ranked.forEach((b) => delete (b as { _all?: unknown })._all);

  return {
    query: f,
    ...(checked.ignoredEnergy ? { ignoredEnergy: checked.ignoredEnergy } : {}),
    mode: "street" as const,
    certificatesOnStreet: certs.length,
    streetNamesMatched: streets, // check these are the street you meant
    postcodesOnStreet: postcodes,
    candidates: ranked,
    warnings,
    subrequestsUsed: budget.used,
    subrequestBudget: budget.cap,
    note:
      "Ranking is deterministic for the same data. Confirm visually with facadePhoto (Cadastre image) or Street View. " +
      "A flat whose seller never registered a certificate cannot be found this way — pass lat/lon (the portal's map pin) " +
      "to also scan Cadastre parcels around it.",
  };
}
