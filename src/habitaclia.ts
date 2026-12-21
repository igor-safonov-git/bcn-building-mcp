// Habitaclia listing pages: the facts the page embeds as JSON.
//
// Every Habitaclia listing page carries `<script>window.__INITIAL_PROPS__ = JSON.parse("…");</script>`. Unlike the page's JSON-LD
// (which strips the house number) and its OpenGraph tags, that payload has the street AND number the portal knows, the map pin,
// build year, floor, the energy certificate (label + kWh/m² + CO₂), the features and the publisher. This module
//   - validates Habitaclia URLs (strict, SSRF-safe),
//   - parses a page's HTML into one structured result (pure; no network),
//   - converts it to a PortalListing for the cross-portal matcher, and
//   - fetches a page (the only place that talks to the network).
//
// Fetching note: Habitaclia answers 403 to this tool's honest bot User-Agent and 200 to a browser one, so pages and robots.txt of
// habitaclia.com are requested with a browser User-Agent (see HABITACLIA_UA). robots.txt is still honoured, a 401 / 403 / 429 /
// bot-check page is final (reported, never retried or worked around), and every request is charged to the Budget.
import { Budget, BudgetExceededError } from "./http.js";
import { floorCode } from "./findListing.js";
import { decimals, pinKindFor } from "./portalMetadata.js";
import { normaliseFuel } from "./heating.js";
import { readCapped, robotsAllows } from "./safeFetch.js";
import type { PortalListing } from "./crossPortal.js";

export const HABITACLIA_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
export const HABITACLIA_ACCEPT = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
export const HABITACLIA_ACCEPT_LANGUAGE = "es-ES,es;q=0.9,ca;q=0.8,en;q=0.7";
export const HABITACLIA_TIMEOUT_MS = 12_000;
export const HABITACLIA_MAX_BYTES = 2_500_000;
export const HABITACLIA_MAX_REDIRECTS = 3;
const MAX_PHOTOS = 8;
const MAX_DESCRIPTION = 4000;

// ---------- URL validation ----------
export type UrlCheck = { ok: true; url: string } | { ok: false; reason: string };

/** Why a URL is not an acceptable Habitaclia URL, or undefined. Only https://habitaclia.com and https://*.habitaclia.com pass. Pure. */
export function habitacliaUrlProblem(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return "not a URL";
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return "not a URL";
  }
  if (u.protocol !== "https:") return "only https:// URLs are allowed";
  if (u.username || u.password) return "credentials in URL";
  if (u.port && u.port !== "443") return "non-standard port";
  const h = u.hostname.toLowerCase().replace(/\.$/, "");
  if (h.startsWith("[") || /^[\d.]+$/.test(h) || h.includes(":")) return "IP-address hosts are not allowed";
  if (h !== "habitaclia.com" && !h.endsWith(".habitaclia.com")) return "not a habitaclia.com host";
  return undefined;
}

export const isHabitacliaUrl = (url: unknown): boolean => habitacliaUrlProblem(url) === undefined;

export function validateHabitacliaUrl(url: unknown): UrlCheck {
  const reason = habitacliaUrlProblem(url);
  return reason ? { ok: false, reason } : { ok: true, url: new URL((url as string).trim()).toString() };
}

// ---------- window.__INITIAL_PROPS__ extraction ----------
const isWs = (c: string | undefined) => c === " " || c === "\n" || c === "\r" || c === "\t" || c === "\f" || c === "\u00a0" || c === "\ufeff";
const skipWs = (s: string, i: number) => {
  while (i < s.length && isWs(s[i])) i++;
  return i;
};
const HEX4 = /^[0-9a-fA-F]{4}$/;
const SIMPLE_ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", "0": "\0" };

/** Read a JS string literal starting at its opening quote; decodes \n, \", \', \\, \/, \xHH, \uHHHH, \u{H…}, line continuations. */
export function readJsString(src: string, start: number): { value: string; end: number } | undefined {
  const quote = src[start];
  if (quote !== '"' && quote !== "'" && quote !== "`") return undefined;
  const parts: string[] = [];
  let chunk = start + 1;
  let i = chunk;
  while (i < src.length) {
    const c = src[i];
    if (c === quote) {
      parts.push(src.slice(chunk, i));
      return { value: parts.join(""), end: i + 1 };
    }
    if (c !== "\\") {
      i++;
      continue;
    }
    parts.push(src.slice(chunk, i));
    const n = src[i + 1];
    i += 2;
    if (n === undefined) return undefined;
    if (n === "u") {
      if (src[i] === "{") {
        const close = src.indexOf("}", i);
        const cp = close > 0 ? parseInt(src.slice(i + 1, close), 16) : NaN;
        if (!(cp >= 0 && cp <= 0x10ffff)) return undefined;
        parts.push(String.fromCodePoint(cp));
        i = close + 1;
      } else {
        const h = src.slice(i, i + 4);
        if (!HEX4.test(h)) return undefined;
        parts.push(String.fromCharCode(parseInt(h, 16)));
        i += 4;
      }
    } else if (n === "x") {
      const h = src.slice(i, i + 2);
      if (!/^[0-9a-fA-F]{2}$/.test(h)) return undefined;
      parts.push(String.fromCharCode(parseInt(h, 16)));
      i += 2;
    } else if (n === "\r") {
      if (src[i] === "\n") i++; // line continuation
    } else if (n === "\n" || n === "\u2028" || n === "\u2029") {
      // line continuation
    } else {
      parts.push(SIMPLE_ESCAPES[n] ?? n);
    }
    chunk = i;
  }
  return undefined;
}

/** The JSON object literal that starts at `start` ("{"), found by balancing braces outside strings. */
function readObjectLiteral(src: string, start: number): string | undefined {
  if (src[start] !== "{") return undefined;
  let depth = 0;
  let inStr = false;
  for (let i = start; i < src.length; i++) {
    const c = src[i];
    if (inStr) {
      if (c === "\\") i++;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return src.slice(start, i + 1);
  }
  return undefined;
}

const tryJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** The value of the expression at `pos`: JSON.parse("…"), a quoted JSON string, or an object literal. */
function valueAt(src: string, pos: number): unknown {
  let i = skipWs(src, pos);
  if (src.startsWith("JSON.parse", i)) {
    i = skipWs(src, i + "JSON.parse".length);
    if (src[i] !== "(") return undefined;
    i = skipWs(src, i + 1);
    const lit = readJsString(src, i);
    const parsed = lit && tryJson(lit.value);
    return typeof parsed === "string" ? tryJson(parsed) : parsed; // a double-encoded payload
  }
  if (src[i] === "{") return tryJson(readObjectLiteral(src, i) ?? "");
  const lit = readJsString(src, i);
  return lit ? tryJson(lit.value) : undefined;
}

type Rec = Record<string, unknown>;
const isRec = (x: unknown): x is Rec => !!x && typeof x === "object" && !Array.isArray(x);

/**
 * The page's `window.__INITIAL_PROPS__` object. Order: every `__INITIAL_PROPS__ =` assignment (JSON.parse("…") with JS escapes,
 * a bare JSON object, or a quoted JSON string); then, when the wrapper differs, any `JSON.parse("…")` / `{"listing":…}` literal in
 * a script that mentions it. Pure.
 */
export function extractInitialProps(html: string): unknown {
  const marker = "__INITIAL_PROPS__";
  let from = 0;
  let firstAt = -1;
  let fallback: Rec | undefined; // an assignment without a listing (search results, other pages): used when no other one has it
  for (;;) {
    const at = html.indexOf(marker, from);
    if (at < 0) break;
    if (firstAt < 0) firstAt = at;
    from = at + marker.length;
    const eq = skipWs(html, from);
    if (html[eq] === "=" && html[eq + 1] !== "=") {
      const v = valueAt(html, eq + 1);
      if (isRec(v)) {
        if ("listing" in v) return v;
        fallback ??= v;
      }
    }
  }
  if (fallback) return fallback;
  if (firstAt < 0) return undefined;
  // Wrapper varies: look at the script that holds the marker.
  const open = html.lastIndexOf("<script", firstAt);
  const close = html.indexOf("</script>", firstAt);
  const script = html.slice(open < 0 ? Math.max(0, firstAt - 200) : open, close < 0 ? undefined : close);
  for (let at = script.indexOf("JSON.parse"); at >= 0; at = script.indexOf("JSON.parse", at + 1)) {
    const v = valueAt(script, at);
    if (isRec(v)) return v;
  }
  for (let at = script.indexOf('{"'); at >= 0; at = script.indexOf('{"', at + 1)) {
    const v = tryJson(readObjectLiteral(script, at) ?? "");
    if (isRec(v) && ("listing" in v || "seo" in v || "initialSearchResultsPage" in v)) return v;
  }
  return undefined;
}

// ---------- parsing ----------
export type Visibility = "ZONE" | "STREET" | "EXACT" | string;

export interface HabitacliaAddress {
  street?: string;
  number?: string;
  fullAddress?: string;
  visibility?: Visibility;
  displayAddressLine?: string;
  displayZoneLine?: string;
  postalCode?: string;
  neighborhood?: string;
  district?: string;
  municipality?: string;
  province?: string;
}

export interface HabitacliaCoordinates {
  lat: number;
  lon: number;
  decimals: number;
  pinKind?: "exact" | "jittered";
}

export interface HabitacliaClues {
  priceEur?: number;
  areaM2?: number;
  usableM2?: number;
  rooms?: number;
  bathrooms?: number;
  /** Normalised the way findListing reads floors: "0" (bajo), "EN" … or a number string like "2". */
  floor?: string;
  floorRaw?: string;
  yearBuilt?: number;
  energyRating?: string;
  energyKwhM2?: number;
  co2KgM2?: number;
  energyStatus?: string;
  hasElevator?: boolean;
  hasTerrace?: boolean;
  isDuplex?: boolean;
  isPenthouse?: boolean;
  isNewBuild?: boolean;
  propertyType?: string;
  propertySubtype?: string;
  orientation?: string;
  heating?: string;
  hotWater?: string;
  agencyName?: string;
  isPrivate?: boolean;
  title?: string;
  description?: string;
  photoUrls?: string[];
}

/** Snake-case arguments for identify_listing / find_listing_building (only populated fields). */
export type IdentifyListingInput = Record<string, string | number | boolean>;

export interface HabitacliaListing {
  ok: boolean;
  reason?: string;
  portal: "habitaclia";
  id?: string;
  reference?: string;
  legacyNumericId?: string | number;
  kind?: string;
  url?: string;
  address: HabitacliaAddress;
  coordinates?: HabitacliaCoordinates;
  clues: HabitacliaClues;
  identifyListingInput: IdentifyListingInput;
  warnings: string[];
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const finite = (v: unknown): number | undefined => {
  const n = typeof v === "string" && v.trim() ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : undefined;
};
const positive = (v: unknown) => {
  const n = finite(v);
  return n !== undefined && n > 0 ? n : undefined;
};
const count = (v: unknown) => {
  const n = finite(v);
  return n !== undefined && n >= 0 && Number.isInteger(n) ? n : undefined;
};
const stringList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").map((x) => x.toUpperCase()) : []);

const ORDINAL_FLOORS: Record<string, number> = {
  FIRST: 1, SECOND: 2, THIRD: 3, FOURTH: 4, FIFTH: 5, SIXTH: 6, SEVENTH: 7, EIGHTH: 8, NINTH: 9, TENTH: 10,
  ELEVENTH: 11, TWELFTH: 12, THIRTEENTH: 13, FOURTEENTH: 14, FIFTEENTH: 15,
};
/** Habitaclia's floor enum -> the text findListing's floorCode reads ("2", "bajo", "entresuelo", "sótano"). */
export function normaliseHabitacliaFloor(raw: unknown): string | undefined {
  const s = str(raw)?.toUpperCase().replace(/[\s-]+/g, "_");
  if (!s) return undefined;
  if (s in ORDINAL_FLOORS) return String(ORDINAL_FLOORS[s]);
  if (/^\d{1,2}$/.test(s)) return String(Number(s));
  if (s === "GROUND" || s === "GROUND_FLOOR") return "bajo";
  if (s === "MEZZANINE" || s === "ENTRESUELO") return "entresuelo";
  if (s === "BASEMENT" || s === "SEMI_BASEMENT" || s === "SEMIBASEMENT") return "sótano";
  if (s === "PENTHOUSE") return "ático";
  const code = floorCode(str(raw));
  return code && /^(\d{1,2}|EN|PR|AT|SA|0|-1)$/.test(code) ? str(raw) : undefined;
}

const COMPASS: Record<string, string> = {
  NORTH: "N", NORTH_EAST: "NE", EAST: "E", SOUTH_EAST: "SE", SOUTH: "S", SOUTH_WEST: "SW", WEST: "W", NORTH_WEST: "NW",
};

function layerValue(layers: unknown, ...types: string[]): string | undefined {
  if (!Array.isArray(layers)) return undefined;
  for (const l of layers) if (isRec(l) && types.includes(String(l.type).toLowerCase())) return str(l.value);
  return undefined;
}

/** `streetNumber` is a house number only when it is not "s/n" or zero. */
function houseNumber(v: unknown): string | undefined {
  const s = typeof v === "number" ? String(v) : str(v);
  return s && !/^(s\s*\/?\s*n|sn|0+)$/i.test(s) ? s : undefined;
}

function surfaceFrom(property: Rec, ...keys: string[]): number | undefined {
  for (const k of keys) {
    const v = positive(property[k]);
    if (v) return v;
  }
  // dynamicFeatures is normally a list of flags; tolerate {name/type, value} entries too
  if (Array.isArray(property.dynamicFeatures)) {
    for (const f of property.dynamicFeatures) {
      if (isRec(f) && /usable|useful|util/i.test(String(f.name ?? f.type ?? f.key))) {
        const v = positive(f.value ?? f.surface);
        if (v) return v;
      }
    }
  }
  return undefined;
}

function jsonLdPostalCode(html: string): string | undefined {
  for (const m of html.matchAll(/<script[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    const hit = /"postalCode"\s*:\s*"(\d{5})"/.exec(m[1]);
    if (hit) return hit[1];
  }
  return undefined;
}

const nothing = (reason: string, url?: string): HabitacliaListing => ({
  ok: false, reason, portal: "habitaclia", ...(url ? { url } : {}), address: {}, clues: {}, identifyListingInput: {}, warnings: [reason],
});

/** Facts of a Habitaclia listing page from its embedded `window.__INITIAL_PROPS__`. Pure; never throws. */
export function parseHabitacliaHtml(html: string, url?: string): HabitacliaListing {
  const pageUrl = url && isHabitacliaUrl(url) ? url : undefined;
  const props = typeof html === "string" ? extractInitialProps(html) : undefined;
  if (!isRec(props)) return nothing("No window.__INITIAL_PROPS__ found: not a Habitaclia listing page (or the page layout changed)", pageUrl);
  const listing = props.listing;
  if (!isRec(listing) || !isRec(listing.summary) || !isRec(listing.property)) {
    const what = "initialSearchResultsPage" in props || "searchResults" in props ? "a search-results page" : "a page without a listing";
    return nothing(`Not a listing page: window.__INITIAL_PROPS__ holds ${what}`, pageUrl);
  }
  const summary = listing.summary;
  const property = listing.property;
  const loc = isRec(summary.location) ? summary.location : {};
  const seo = isRec(props.seo) ? props.seo : {};
  const productLd = isRec(seo.productJsonLd) ? seo.productJsonLd : {};
  const warnings: string[] = [];

  // ----- address
  const addr = isRec(loc.address) ? loc.address : {};
  const street = str(addr.streetName);
  const number = street ? houseNumber(addr.streetNumber) : undefined;
  const visibility = str(loc.visibility)?.toUpperCase();
  const postalCode =
    [isRec(productLd.address) ? productLd.address.postalCode : undefined, loc.postalCode, jsonLdPostalCode(html)]
      .map((p) => (typeof p === "string" || typeof p === "number" ? String(p).trim() : ""))
      .find((p) => /^\d{5}$/.test(p));
  const address: HabitacliaAddress = {
    street,
    number,
    fullAddress: street ? (number ? `${street} ${number}` : street) : undefined,
    visibility,
    displayAddressLine: str(loc.displayAddressLine),
    displayZoneLine: str(loc.displayZoneLine),
    postalCode,
    neighborhood: layerValue(loc.layers, "neighbourhood", "neighborhood"),
    district: str(loc.district) ?? layerValue(loc.layers, "district"),
    municipality: str(loc.municipality) ?? layerValue(loc.layers, "municipality"),
    province: str(loc.province) ?? layerValue(loc.layers, "province"),
  };
  if (!street) warnings.push("The page shows no street name for this listing.");
  else if (!number) warnings.push(`No house number in the embedded data (visibility ${visibility ?? "unknown"}): only the street is known.`);
  if (visibility === "ZONE") warnings.push("Visibility ZONE: Habitaclia hides the exact address of this listing, so the embedded street / number and the pin are approximate — verify them.");

  // ----- pin
  let coordinates: HabitacliaCoordinates | undefined;
  const c = isRec(loc.coordinates) ? loc.coordinates : {};
  const lat = finite(c.latitude), lon = finite(c.longitude);
  if (lat !== undefined && lon !== undefined && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && !(lat === 0 && lon === 0)) {
    coordinates = { lat, lon, decimals: Math.max(decimals(lat), decimals(lon)), pinKind: pinKindFor("habitaclia", lat, lon) };
    if (coordinates.pinKind === "jittered") warnings.push(`The pin has ${coordinates.decimals} decimals: Habitaclia moved it by roughly 20–100 m, so it is not the entrance.`);
  } else warnings.push("The page has no usable map coordinates.");

  // ----- clues
  const features = isRec(property.features) ? property.features : {};
  const has = stringList(features.has), hasNot = stringList(features.hasNot);
  const terrace = isRec(property.terrace) ? property.terrace : {};
  const terraceHas = typeof terrace.has === "boolean" ? terrace.has : undefined;
  const hasTerrace = terraceHas === true || has.includes("TERRACE") ? true : terraceHas === false && !(positive(terrace.surface)) ? false : hasNot.includes("TERRACE") ? false : undefined;
  const propertyType = str(property.propertyType), propertySubtype = str(property.propertySubtype);
  const kinds = `${propertyType ?? ""} ${propertySubtype ?? ""}`.toLowerCase();
  const floorRaw = str(property.floor);
  const floor = normaliseHabitacliaFloor(floorRaw);
  if (floorRaw && !floor) warnings.push(`Unrecognised floor value "${floorRaw}": not used.`);

  const cert = isRec(property.energyEfficiencyCertificate) ? property.energyEfficiencyCertificate : {};
  const certData = isRec(cert.data) ? cert.data : {};
  const cons = isRec(certData.consumption) ? certData.consumption : {};
  const emis = isRec(certData.emissions) ? certData.emissions : {};
  const letter = [cons.label, emis.label].map((l) => str(l)?.toUpperCase()).find((l) => l && /^[A-G]$/.test(l));
  const energyStatus = str(cert.status)?.toUpperCase();
  if (energyStatus && energyStatus !== "AVAILABLE") warnings.push(`Energy certificate status ${energyStatus}: no rating published.`);

  const year = finite(property.constructionYear);
  const yearBuilt = year !== undefined && Number.isInteger(year) && year >= 1700 && year <= new Date().getFullYear() + 5 ? year : undefined;
  const price = isRec(listing.transaction) && isRec(listing.transaction.price) ? listing.transaction.price : {};
  const publisher = isRec(summary.publisher) ? summary.publisher : {};
  const multimedia = isRec(summary.multimedia) ? summary.multimedia : {};
  const photoUrls = (Array.isArray(multimedia.images) ? multimedia.images : [])
    .map((i) => (isRec(i) ? str(i.url) : str(i)))
    .filter((u): u is string => !!u && /^https:\/\//i.test(u))
    .slice(0, MAX_PHOTOS);
  const description = str(summary.description);
  const listingUrl = pageUrl ?? (str(seo.canonical) && isHabitacliaUrl(seo.canonical) ? str(seo.canonical) : str(productLd.url) && isHabitacliaUrl(productLd.url) ? str(productLd.url) : undefined);

  const clues: HabitacliaClues = {
    priceEur: price.hidden === true ? undefined : positive(price.amount),
    areaM2: positive(property.builtSurface),
    usableM2: surfaceFrom(property, "usableSurface", "usefulSurface", "usableArea", "utilSurface", "surfaceUseful"),
    rooms: count(property.rooms),
    bathrooms: count(property.bathrooms),
    floor,
    floorRaw,
    yearBuilt,
    energyRating: letter,
    energyKwhM2: positive(cons.value),
    co2KgM2: positive(emis.value),
    energyStatus,
    hasElevator: has.includes("ELEVATOR") ? true : hasNot.includes("ELEVATOR") ? false : undefined,
    hasTerrace,
    isDuplex: /d[uú]plex|triplex/.test(kinds) ? true : undefined,
    isPenthouse: /penthouse|[aá]tico|[aà]tic/.test(kinds) ? true : undefined,
    isNewBuild: str(listing.kind) === "typology" || /\/obra-nueva\//i.test(listingUrl ?? "") ? true : undefined,
    propertyType,
    propertySubtype,
    orientation: str(property.orientation),
    heating: str(property.heating),
    hotWater: str(property.hotWater),
    agencyName: str(publisher.tradeName) ?? str(publisher.name),
    isPrivate: typeof publisher.isPrivate === "boolean" ? publisher.isPrivate : undefined,
    title: str(summary.title),
    description,
    photoUrls: photoUrls.length ? photoUrls : undefined,
  };

  const out: HabitacliaListing = {
    ok: true,
    portal: "habitaclia",
    id: str(listing.id),
    reference: str(listing.reference),
    legacyNumericId: typeof listing.legacyNumericId === "number" ? listing.legacyNumericId : str(listing.legacyNumericId),
    kind: str(listing.kind),
    url: listingUrl,
    address: dropUndefined(address),
    ...(coordinates ? { coordinates } : {}),
    clues: dropUndefined(clues),
    identifyListingInput: {},
    warnings,
  };
  out.identifyListingInput = identifyInputOf(out);
  return out;
}

function dropUndefined<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

/** Snake-case facts for identify_listing / find_listing_building. Only populated fields. */
export function identifyInputOf(l: Pick<HabitacliaListing, "address" | "coordinates" | "clues" | "kind">): IdentifyListingInput {
  const { address: a, coordinates: p, clues: c } = l;
  const heatingFuel = c.heating && normaliseFuel(c.heating.replace(/_/g, " ")) ? c.heating.replace(/_/g, " ").toLowerCase() : undefined;
  const orientation = c.orientation ? COMPASS[c.orientation.toUpperCase()] : undefined;
  // An EXACT listing shows the real address: its house number pins the search to that number. A short pin counts as "exact" only
  // then — on a ZONE / STREET listing the page's own pin may still be offset, and a wrong "exact" outweighs every other clue.
  const exactAddress = a.visibility === "EXACT";
  const pinKind = p?.pinKind === "jittered" ? "jittered" : exactAddress && p ? "exact" : undefined;
  const houseNo = exactAddress && a.number && /^\d{1,4}/.test(a.number) ? parseInt(a.number, 10) : undefined;
  const out: Record<string, string | number | boolean | undefined> = {
    street: a.street,
    number_from: houseNo,
    number_to: houseNo,
    lat: p?.lat,
    lon: p?.lon,
    pin_kind: pinKind,
    postal_code: a.postalCode,
    neighbourhood: a.neighborhood,
    area_m2: c.areaM2,
    usable_m2: c.usableM2,
    floor: c.floor,
    year_built: c.yearBuilt,
    energy_letter: c.energyRating,
    energy_kwh_m2: c.energyKwhM2,
    co2_kg_m2: c.co2KgM2,
    heating_fuel: heatingFuel,
    orientation,
    has_elevator: c.hasElevator,
    has_terrace: c.hasTerrace,
    is_duplex: c.isDuplex,
    new_build: c.isNewBuild,
    operation: "sale",
    price_eur: c.priceEur,
    rooms: c.rooms,
    bathrooms: c.bathrooms,
    agency_name: c.agencyName,
    description: c.description?.slice(0, MAX_DESCRIPTION),
  };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined)) as IdentifyListingInput;
}

/** The parsed page as a PortalListing for the cross-portal matcher (energyRating -> energyLetter, agencyName -> agency). Pure. */
export function toPortalListing(p: HabitacliaListing): PortalListing {
  const { address: a, coordinates: pin, clues: c } = p;
  const l: PortalListing = {
    id: p.id, portal: "habitaclia", url: p.url, title: c.title, description: c.description, priceEur: c.priceEur, areaM2: c.areaM2,
    usableM2: c.usableM2, rooms: c.rooms, bathrooms: c.bathrooms, floor: c.floor, agency: c.agencyName, street: a.street, number: a.number,
    address: a.fullAddress, postalCode: a.postalCode, lat: pin?.lat, lon: pin?.lon, yearBuilt: c.yearBuilt, energyLetter: c.energyRating,
    energyKwhM2: c.energyKwhM2, co2KgM2: c.co2KgM2, photoUrls: c.photoUrls,
  };
  return dropUndefined(l);
}

// ---------- fetching ----------
export const BOT_CHECK = /captcha-delivery|g-recaptcha|h-captcha|cf-challenge|cf-turnstile|datadome|px-captcha|are you (a )?human|access denied|request blocked/i;

export type HabitacliaFailure = "invalid-url" | "blocked" | "robots" | "not-found" | "too-large" | "not-listing" | "error" | "budget";

export interface HabitacliaFetchOptions {
  budget?: Budget;
  timeoutMs?: number;
  maxBytes?: number;
  /** Check robots.txt first (default true). The cross-portal fetcher has done it already and passes false. */
  checkRobots?: boolean;
  /** robots.txt text already read (skips the request). */
  robotsTxt?: string;
}

export interface HabitacliaFetchResult {
  ok: boolean;
  url: string;
  finalUrl?: string;
  status?: number;
  reason?: HabitacliaFailure;
  detail?: string;
  /** Present whenever a page was read, also when it is not a listing (then `listing.ok` is false). */
  listing?: HabitacliaListing;
  html?: string;
}

interface RawGet { ok: boolean; status?: number; finalUrl: string; text?: string; reason?: HabitacliaFailure; detail?: string }

/** One guarded GET: https habitaclia.com only, redirects followed by hand (each hop re-validated, at most 3), browser headers, no retry. */
export async function habitacliaGet(url: string, opts: Pick<HabitacliaFetchOptions, "budget" | "timeoutMs" | "maxBytes"> = {}): Promise<RawGet> {
  const { budget, timeoutMs = HABITACLIA_TIMEOUT_MS, maxBytes = HABITACLIA_MAX_BYTES } = opts;
  let current = url;
  for (let hop = 0; hop <= HABITACLIA_MAX_REDIRECTS; hop++) {
    const bad = habitacliaUrlProblem(current);
    if (bad) return { ok: false, finalUrl: current, reason: "invalid-url", detail: bad };
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      budget?.take();
      const res = await fetch(current, {
        redirect: "manual",
        signal: ctrl.signal,
        headers: { "User-Agent": HABITACLIA_UA, Accept: HABITACLIA_ACCEPT, "Accept-Language": HABITACLIA_ACCEPT_LANGUAGE },
      });
      const loc = res.headers.get("location");
      if (res.status >= 300 && res.status < 400 && loc) {
        await res.body?.cancel();
        try {
          current = new URL(loc, current).toString();
        } catch {
          return { ok: false, finalUrl: current, status: res.status, reason: "error", detail: "invalid redirect location" };
        }
        continue;
      }
      if (!res.ok) {
        await res.body?.cancel();
        const reason: HabitacliaFailure = [401, 403, 429, 451].includes(res.status) ? "blocked" : res.status === 404 || res.status === 410 ? "not-found" : "error";
        return { ok: false, finalUrl: current, status: res.status, reason, detail: `HTTP ${res.status}` };
      }
      const bytes = await readCapped(res, maxBytes);
      if (!bytes) return { ok: false, finalUrl: current, status: res.status, reason: "too-large", detail: `larger than ${maxBytes} bytes` };
      return { ok: true, finalUrl: current, status: res.status, text: new TextDecoder().decode(bytes) };
    } catch (e) {
      if (e instanceof BudgetExceededError) return { ok: false, finalUrl: current, reason: "budget", detail: e.message };
      const aborted = (e as Error).name === "AbortError";
      return { ok: false, finalUrl: current, reason: "error", detail: aborted ? `timed out after ${timeoutMs} ms` : (e as Error).message };
    } finally {
      clearTimeout(timer);
    }
  }
  return { ok: false, finalUrl: current, reason: "error", detail: `more than ${HABITACLIA_MAX_REDIRECTS} redirects` };
}

/** robots.txt text of a Habitaclia host: "" when it has none (404), null when it could not be read (refused / failed). */
export async function habitacliaRobots(origin: string, opts: Pick<HabitacliaFetchOptions, "budget"> = {}): Promise<string | null | "budget"> {
  const r = await habitacliaGet(`${origin}/robots.txt`, { budget: opts.budget, maxBytes: 500_000 });
  if (r.reason === "budget") return "budget";
  return r.ok ? r.text ?? "" : r.reason === "not-found" ? "" : null;
}

/**
 * Fetch one Habitaclia listing page and parse it. Fails cleanly and never retries: a 401 / 403 / 429 or a bot-check page is
 * reported as `blocked`. Network access is plain HTTP GET with browser headers; nothing is executed.
 */
export async function fetchHabitacliaListing(url: string, opts: HabitacliaFetchOptions = {}): Promise<HabitacliaFetchResult> {
  const check = validateHabitacliaUrl(url);
  if (!check.ok) return { ok: false, url, reason: "invalid-url", detail: check.reason };
  const u = new URL(check.url);
  let robots: string | null | "budget" = opts.robotsTxt ?? "";
  if (opts.checkRobots !== false) {
    robots = opts.robotsTxt ?? (await habitacliaRobots(u.origin, { budget: opts.budget }));
    if (robots === "budget") return { ok: false, url, reason: "budget", detail: "subrequest budget reached" };
    if (robots === null) return { ok: false, url, reason: "blocked", detail: `${u.hostname} refused or failed to serve robots.txt — page not fetched` };
    if (!robotsAllows(robots, u.pathname + u.search)) return { ok: false, url, reason: "robots", detail: `${u.hostname} robots.txt disallows automated access to this page` };
  }
  const r = await habitacliaGet(check.url, opts);
  if (!r.ok) {
    const detail = r.reason === "blocked" ? `${u.hostname} refused automated access (${r.detail}); not retried — supply the listing fields yourself` : r.detail;
    return { ok: false, url, finalUrl: r.finalUrl, status: r.status, reason: r.reason, detail };
  }
  if (opts.checkRobots !== false && typeof robots === "string" && !robotsAllows(robots, new URL(r.finalUrl).pathname)) {
    return { ok: false, url, finalUrl: r.finalUrl, status: r.status, reason: "robots", detail: "redirected to a page robots.txt disallows" };
  }
  const html = r.text!;
  const listing = parseHabitacliaHtml(html, r.finalUrl);
  if (!listing.ok) {
    const blocked = BOT_CHECK.test(html);
    return {
      ok: false, url, finalUrl: r.finalUrl, status: r.status, listing, html,
      reason: blocked ? "blocked" : "not-listing",
      detail: blocked ? `${u.hostname} served a bot-check page; not bypassed — supply the listing fields yourself` : listing.reason,
    };
  }
  return { ok: true, url, finalUrl: r.finalUrl, status: r.status, listing, html };
}
