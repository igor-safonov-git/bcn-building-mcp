// Cross-portal duplicate matching: the same flat is often advertised on Idealista, Fotocasa, Habitaclia, Pisos.com,
// Yaencontre and agency sites, and one of them may show the street or number the others hide.
//
// Candidates are supplied by the caller (agent / browser / Firecrawl). Optionally a public listing URL is read for its
// JSON-LD / OpenGraph metadata (opt-in, robots.txt respected, 401/403/429 and captcha pages are final: no workarounds).
import { Budget, BudgetExceededError } from "./http.js";
import { floorCode, deaccent, streetTokens } from "./findListing.js";
import { safeFetch, robotsAllows, urlProblem } from "./safeFetch.js";
import { PhotoPrint, comparePhotos, printFromBytes, urlFingerprint, isHash } from "./imageHash.js";
import { isHabitacliaUrl, parseHabitacliaHtml, toPortalListing, fetchHabitacliaListing, habitacliaRobots } from "./habitaclia.js";
import { PortalCircle, CircleTightening, normaliseCircle, dedupeCircles, selectCircles, tighteningOf } from "./portalCircles.js";

export interface PortalListing {
  id?: string;
  portal?: string;
  url?: string;
  title?: string;
  description?: string;
  priceEur?: number;
  areaM2?: number; // built
  usableM2?: number;
  rooms?: number; // bedrooms
  bathrooms?: number;
  floor?: string;
  agency?: string;
  street?: string;
  number?: string;
  address?: string;
  postalCode?: string;
  lat?: number;
  lon?: number;
  lng?: number; // alias of lon (some callers send lng)
  radiusM?: number; // radius of the portal's approximate-location circle around lat/lon
  yearBuilt?: number;
  energyLetter?: string;
  energyKwhM2?: number;
  co2KgM2?: number;
  photoHashes?: string[]; // 16-hex dHash
  photoUrls?: string[];
  photoBase64?: string[];
}

export interface AddressClue {
  street?: string;
  number?: string;
  address: string;
  postalCode?: string;
  portal?: string;
  url?: string;
  source: "field" | "title" | "description";
  matchProbability: number;
  level: MatchLevel;
}

export type MatchLevel = "high" | "medium" | "low";

export interface ListingMatch {
  index: number;
  portal?: string;
  url?: string;
  probability: number;
  level: MatchLevel;
  agreements: string[];
  conflicts: string[];
  photo: string;
}

export interface ClueConflict {
  field: string;
  chosen: unknown;
  chosenPortal?: string;
  alternative: unknown;
  alternativePortal?: string;
}

/** Facts the portals of one flat may each show a part of. */
export const MERGE_FIELDS = ["yearBuilt", "areaM2", "usableM2", "energyLetter", "energyKwhM2", "co2KgM2", "floor", "rooms", "bathrooms", "street", "number", "address", "postalCode"] as const;
export type MergeField = (typeof MERGE_FIELDS)[number];
export type MergedValues = Partial<Pick<PortalListing, MergeField>>;

export interface MergedClues {
  /** Every merged field of the target, own values and filled ones. */
  values: MergedValues;
  /** Only the fields the target lacked and a confident duplicate supplied. */
  filled: MergedValues;
  /** Field -> portal that supplied it ("target" for the target's own value). */
  provenance: Record<string, string>;
  /** Fields where two sources disagree: the target / higher-confidence value was kept. */
  conflicts: ClueConflict[];
  /** Location circles of the target and of the confident duplicates (identical ones merged). */
  circles: PortalCircle[];
}

export interface CrossPortalResult {
  matches: ListingMatch[];
  leakedAddress?: AddressClue;
  addressClues: AddressClue[];
  warnings: string[];
  /** Present when a confident duplicate filled a missing fact or disagreed with one. */
  mergedClues?: MergedClues;
  /** Present when the target or a confident duplicate carries a location circle. */
  circleTightening?: CircleTightening;
}

export const PORTALS: Record<string, RegExp> = {
  idealista: /(^|\.)idealista\.(com|pt|it)$/,
  fotocasa: /(^|\.)fotocasa\.es$/,
  habitaclia: /(^|\.)habitaclia\.com$/,
  "pisos.com": /(^|\.)pisos\.com$/,
  yaencontre: /(^|\.)yaencontre\.com$/,
};

export function portalFromUrl(url?: string): string | undefined {
  if (!url) return undefined;
  try {
    const h = new URL(url).hostname.toLowerCase();
    return Object.entries(PORTALS).find(([, re]) => re.test(h))?.[0] ?? "agency";
  } catch {
    return undefined;
  }
}

// ---------- normalisation ----------
const AGENCY_NOISE = new Set([
  "sl", "slu", "sa", "scp", "cb", "slp", "real", "estate", "inmobiliaria", "immobiliaria", "immobles", "inmuebles", "inmo", "immo", "finques",
  "fincas", "agencia", "agency", "properties", "property", "servicios", "serveis", "inmobiliarios", "immobiliaris", "grupo", "grup", "group",
  "barcelona", "bcn", "de", "del", "la", "el", "i", "y", "and", "the", "asesores", "gestion", "gestio",
]);

export function agencyTokens(name?: string): string[] {
  if (!name) return [];
  const flat = deaccent(name).toLowerCase().replace(/\bs\.?\s?l\.?\s?u?\.?(?=\W|$)|\bs\.\s?a\.?(?=\W|$)/g, " ").replace(/[^a-z0-9]+/g, " ").trim();
  const all = flat.split(" ").filter(Boolean);
  const core = all.filter((t) => !AGENCY_NOISE.has(t));
  return core.length ? core : all;
}

/** Token overlap (Dice) with one-typo tolerance on longer tokens. 0..1. */
export function agencySimilarity(a?: string, b?: string): number {
  const x = agencyTokens(a), y = agencyTokens(b);
  if (!x.length || !y.length) return 0;
  if (x.join("") === y.join("")) return 1;
  const oneEdit = (p: string, q: string) => {
    if (p === q) return true;
    if (Math.min(p.length, q.length) < 5 || Math.abs(p.length - q.length) > 1) return false;
    let i = 0;
    while (i < p.length && p[i] === q[i]) i++;
    return p.slice(i + 1) === q.slice(i + 1) || p.slice(i) === q.slice(i + 1) || p.slice(i + 1) === q.slice(i);
  };
  const hit = x.filter((t) => y.some((u) => oneEdit(t, u))).length;
  return Math.min(1, (2 * hit) / (x.length + y.length));
}

export type PriceVerdict = "exact" | "rounded" | "close" | "miss";

export function comparePrice(a: number, b: number): PriceVerdict {
  const d = Math.abs(a - b);
  if (d < 1) return "exact";
  const rel = d / Math.max(a, b);
  // one portal shows the asking price, another a rounded one (249.900 vs 250.000; 1 % steps)
  if (rel <= 0.01 && [1000, 5000, 10000].some((s) => Math.round(a / s) * s === Math.round(b / s) * s || d <= 500)) return "rounded";
  return rel <= 0.05 ? "close" : "miss";
}

/** Best area agreement between two listings, allowing built vs usable. */
export function compareArea(a: PortalListing, b: PortalListing): "exact" | "close" | "miss" | undefined {
  const rel = (x: number, y: number) => Math.abs(x - y) / Math.max(x, y);
  const same: [number?, number?][] = [[a.areaM2, b.areaM2], [a.usableM2, b.usableM2]];
  const pairs = same.filter((p): p is [number, number] => !!p[0] && !!p[1]);
  if (pairs.length) {
    const d = Math.min(...pairs.map(([x, y]) => rel(x, y)));
    if (d <= 0.025) return "exact";
    if (d <= 0.08) return "close";
  }
  const cross: [number?, number?][] = [[a.usableM2, b.areaM2], [b.usableM2, a.areaM2]];
  const cp = cross.filter((p): p is [number, number] => !!p[0] && !!p[1]);
  if (cp.some(([u, built]) => u / built >= 0.75 && u / built <= 1.03)) return "close";
  // a single figure per side may itself be built on one portal and usable on the other
  const x = a.areaM2 ?? a.usableM2, y = b.areaM2 ?? b.usableM2;
  if (!pairs.length && !cp.length) {
    if (!x || !y) return undefined;
    const d = rel(x, y);
    return d <= 0.025 ? "exact" : d <= 0.12 ? "close" : "miss";
  }
  return "miss";
}

// No /i flag: it would let \p{Lu} match lower case and swallow the words after the name ("… en el Poblenou").
const eitherCase = (alt: string) =>
  alt.replace(/\\.|\p{Ll}/gu, (m) => (m.startsWith("\\") ? m : `[${m}${m.toUpperCase()}]`));
const STREET_KINDS = "carrer|calle|c\\/|avinguda|avenida|avda\\.?|av\\.|passeig|paseo|pg\\.|plaça|plaza|rambla|ronda|travessera|travesera|passatge|pasaje|gran via|via";
const STREET_RE = new RegExp(
  String.raw`(?<!\p{L})(${eitherCase(STREET_KINDS)})\s*` +
    String.raw`((?:(?:de\s+la|de\s+les|de\s+los|dels|del|de|d['’]|la|les|el|els|l['’])\s*)*\p{Lu}[\p{L}'’·-]*(?:\s+(?:(?:de\s+les|de\s+la|de|del|dels|d['’]|i|y|la|el)\s*)?\p{Lu}[\p{L}'’·-]*){0,4})` +
    // house number, unless the figure is evidently something else ("3 habitaciones", "80 m²")
    String.raw`(?:\s*,?\s*(?:[nN][º°oO.]{0,2}\s*)?(\d{1,4})(?!\d|\s*(?:m²|m2|m\b|metros|metres|min|€|[.,]\d|º|ª|hab|dorm|ba[ñn]|bany|rooms|bed)))?`,
  "u",
);

/** "… en Carrer de Pallars, 120 …" -> { street: "Carrer de Pallars", number: "120" }. Pure. */
export function parseStreet(text?: string): { street: string; number?: string } | undefined {
  if (!text) return undefined;
  const m = STREET_RE.exec(text);
  if (!m) return undefined;
  return { street: `${m[1]} ${m[2]}`.replace(/\s+/g, " ").trim(), ...(m[3] ? { number: m[3] } : {}) };
}

export function addressOf(l: PortalListing): Omit<AddressClue, "matchProbability" | "level"> | undefined {
  const base = { portal: l.portal ?? portalFromUrl(l.url), url: l.url, postalCode: l.postalCode };
  const build = (street: string | undefined, number: string | undefined, source: AddressClue["source"]) =>
    street ? { ...base, source, street, ...(number ? { number } : {}), address: number ? `${street} ${number}` : street } : undefined;
  if (l.street) {
    const trailing = /^(.*?)[\s,]+(\d{1,4}[A-Za-z]?)\s*$/.exec(l.street);
    return build(trailing ? trailing[1] : l.street, l.number ?? trailing?.[2], "field");
  }
  for (const [text, source] of [[l.address, "field"], [l.title, "title"], [l.description, "description"]] as const) {
    const p = parseStreet(text);
    if (p) return build(p.street, p.number ?? l.number, source);
  }
  return undefined;
}

export const sameStreet = (a: string, b: string) => {
  const x = streetTokens(a), y = streetTokens(b);
  if (!x.length || !y.length) return false;
  const [s, l] = x.length <= y.length ? [x, y] : [y, x];
  return s.every((t) => l.includes(t));
};

// ---------- matching (pure) ----------
const PRIOR_LOGIT = -2;

export function scoreMatch(target: PortalListing, cand: PortalListing, targetPhotos: PhotoPrint[] = [], candPhotos: PhotoPrint[] = []): Omit<ListingMatch, "index"> {
  let logit = PRIOR_LOGIT;
  const agreements: string[] = [];
  const conflicts: string[] = [];
  let hard = 0;
  const yes = (w: number, s: string) => { logit += w; agreements.push(s); };
  const no = (w: number, s: string, isHard = false) => { logit -= w; conflicts.push(s); if (isHard) hard++; };

  if (target.priceEur && cand.priceEur) {
    const v = comparePrice(target.priceEur, cand.priceEur);
    if (v === "miss") no(2.5, `price ${cand.priceEur} vs ${target.priceEur}`, true);
    else yes(v === "exact" ? 2.2 : v === "rounded" ? 1.8 : 0.7, `price ${v} (${cand.priceEur})`);
  }
  const area = compareArea(target, cand);
  if (area === "miss") no(2, `area ${cand.areaM2 ?? cand.usableM2} m²`, true);
  else if (area) yes(area === "exact" ? 1.6 : 0.7, `area ${area} (${cand.areaM2 ?? cand.usableM2} m²)`);
  if (target.rooms !== undefined && cand.rooms !== undefined) {
    if (target.rooms === cand.rooms) yes(0.8, `${cand.rooms} rooms`);
    else no(Math.abs(target.rooms - cand.rooms) > 1 ? 1.8 : 0.8, `${cand.rooms} rooms vs ${target.rooms}`, Math.abs(target.rooms - cand.rooms) > 1);
  }
  if (target.bathrooms !== undefined && cand.bathrooms !== undefined) {
    if (target.bathrooms === cand.bathrooms) yes(0.5, `${cand.bathrooms} bathrooms`);
    else no(0.8, `${cand.bathrooms} bathrooms vs ${target.bathrooms}`);
  }
  const tf = floorCode(target.floor), cf = floorCode(cand.floor);
  if (tf && cf) {
    if (tf === cf) yes(1.2, `floor ${cand.floor}`);
    else no(1.8, `floor ${cand.floor} vs ${target.floor}`, true);
  }
  if (target.agency && cand.agency) {
    const s = agencySimilarity(target.agency, cand.agency);
    if (s >= 0.6) yes(1.2 * s, `agency ${cand.agency}`);
  }
  const ta = addressOf(target), ca = addressOf(cand);
  if (ta?.street && ca?.street) {
    if (!sameStreet(ta.street, ca.street)) no(2, `street ${ca.street}`, true);
    else {
      yes(1, `street ${ca.street}`);
      if (ta.number && ca.number) ta.number === ca.number ? yes(1, `number ${ca.number}`) : no(2, `number ${ca.number} vs ${ta.number}`, true);
    }
  }
  const photo = comparePhotos(targetPhotos, candPhotos);
  if (photo.verdict === "same") yes(photo.matches >= 2 ? 6 : 4, `${photo.matches} identical photo(s) by ${photo.method}`);
  else if (photo.verdict === "similar") yes(0.4, "similar photo colours");
  else if (photo.verdict === "different") logit -= 0.3;

  const probability = Math.round((1 / (1 + Math.exp(-logit))) * 1000) / 1000;
  // price + m² + rooms alone repeats across identical flats: a confident duplicate also needs the floor, agency or a photo
  const distinctive = agreements.some((a) => /^(floor|agency|number) /.test(a));
  const strong = photo.verdict === "same" || (agreements.length >= 3 && distinctive);
  const level: MatchLevel = probability >= 0.9 && strong && (hard === 0 || (photo.matches >= 2 && hard === 1)) ? "high" : probability >= 0.6 && hard <= 1 ? "medium" : "low";
  return {
    portal: cand.portal ?? portalFromUrl(cand.url),
    url: cand.url,
    probability,
    level,
    agreements,
    conflicts,
    photo: photo.verdict === "unknown" ? "not compared" : photo.verdict,
  };
}

/** Address the candidates reveal that the target does not already have. Pure. */
export function leakedAddress(target: PortalListing, candidates: PortalListing[], matches: ListingMatch[]): { leaked?: AddressClue; clues: AddressClue[]; warnings: string[] } {
  const have = addressOf(target);
  const clues: AddressClue[] = [];
  for (const m of matches) {
    if (m.level === "low") continue;
    const a = addressOf(candidates[m.index]);
    if (!a?.street) continue;
    // nothing new: same street and no number the target lacks
    if (have?.street && sameStreet(have.street, a.street) && (!a.number || have.number === a.number)) continue;
    clues.push({ ...a, matchProbability: m.probability, level: m.level });
  }
  const high = clues.filter((c) => c.level === "high").sort((a, b) => Number(!!b.number) - Number(!!a.number) || b.matchProbability - a.matchProbability);
  const best = high[0];
  const warnings: string[] = [];
  if (best && high.some((c) => !sameStreet(c.street!, best.street!) || (c.number && best.number && c.number !== best.number))) {
    warnings.push(`High-confidence duplicates disagree on the address (${[...new Set(high.map((c) => c.address))].join(" / ")}) — none was applied.`);
    return { clues, warnings };
  }
  return { leaked: best, clues, warnings };
}


// ---------- complementary clues ----------
const portalName = (l: PortalListing, i: number) => l.portal ?? portalFromUrl(l.url) ?? `candidate ${i + 1}`;

/** A merge field's value in a listing. The address parts come from addressOf (field, title or description). */
function clueOf(l: PortalListing, field: MergeField): unknown {
  if (field === "street" || field === "number" || field === "address") return addressOf(l)?.[field];
  if (field === "postalCode") return addressOf(l)?.postalCode ?? l.postalCode;
  const v = l[field];
  return v === "" ? undefined : v;
}

const digits = (v: unknown) => String(v).replace(/\D/g, "");

/** Do two values name the same thing? Areas allow 2.5 %, energy figures 0.5 % (portals round), text is compared normalised. */
function sameClue(field: MergeField, a: unknown, b: unknown): boolean {
  switch (field) {
    case "areaM2": case "usableM2": return Math.abs((a as number) - (b as number)) / Math.max(a as number, b as number) <= 0.025;
    case "energyKwhM2": case "co2KgM2": return Math.abs((a as number) - (b as number)) <= Math.max(0.05, 0.005 * Math.max(a as number, b as number));
    case "energyLetter": return String(a).toUpperCase() === String(b).toUpperCase();
    case "floor": { const x = floorCode(String(a)), y = floorCode(String(b)); return !!x && x === y; }
    case "street": return sameStreet(String(a), String(b));
    case "number": return String(a).replace(/[\s.,ºª-]/g, "").toUpperCase() === String(b).replace(/[\s.,ºª-]/g, "").toUpperCase();
    case "postalCode": return digits(a) === digits(b);
    case "address": return deaccent(String(a)).toLowerCase().replace(/\W+/g, " ").trim() === deaccent(String(b)).toLowerCase().replace(/\W+/g, " ").trim();
    default: return a === b;
  }
}

/** A listing's location circle, when it has a position AND a radius. */
export function listingCircle(l: PortalListing, portal?: string): PortalCircle | undefined {
  if (l.lat === undefined || l.radiusM === undefined) return undefined;
  return normaliseCircle({ lat: l.lat, lon: l.lon, lng: l.lng, radiusM: l.radiusM, portal: portal ?? l.portal ?? portalFromUrl(l.url) }, l.radiusM);
}

/**
 * Complete the target with what its confident duplicates (level high / medium, best probability first) show:
 *  - a field the target lacks is taken from the most probable duplicate that has it (provenance names the portal);
 *  - when two sources give different values, the target's (else the more probable duplicate's) is kept and the disagreement is
 *    recorded in `conflicts` — nothing is overwritten;
 *  - `address` is rebuilt from the merged street + number.
 * `matches[].index` points into `candidates`. Pure.
 */
export function mergeCrossPortalClues(target: PortalListing, candidates: PortalListing[], matches: ListingMatch[]): MergedClues {
  const confident = matches
    .filter((m) => (m.level === "high" || m.level === "medium") && candidates[m.index])
    .sort((a, b) => b.probability - a.probability || a.index - b.index);
  const sources = [{ l: target, portal: "target" }, ...confident.map((m) => ({ l: candidates[m.index], portal: portalName(candidates[m.index], m.index) }))];
  const values: Record<string, unknown> = {};
  const filled: Record<string, unknown> = {};
  const provenance: Record<string, string> = {};
  const conflicts: ClueConflict[] = [];
  for (const field of MERGE_FIELDS) {
    if (field === "address") continue; // rebuilt below
    let chosen: { v: unknown; portal: string } | undefined;
    const seenAlt: unknown[] = [];
    for (const { l, portal } of sources) {
      const v = clueOf(l, field);
      if (v === undefined || v === null || Number.isNaN(v)) continue;
      if (!chosen) { chosen = { v, portal }; continue; }
      if (sameClue(field, chosen.v, v) || seenAlt.some((x) => sameClue(field, x, v))) continue;
      seenAlt.push(v);
      conflicts.push({ field, chosen: chosen.v, chosenPortal: chosen.portal, alternative: v, alternativePortal: portal });
    }
    if (!chosen) continue;
    values[field] = chosen.v;
    provenance[field] = chosen.portal;
    if (chosen.portal !== "target") filled[field] = chosen.v;
  }
  const street = values.street as string | undefined;
  if (street) {
    const number = values.number as string | undefined;
    const own = addressOf(target);
    const address = number ? `${street} ${number}` : street;
    values.address = address;
    const fromOther = !!(filled.street || filled.number);
    provenance.address = fromOther ? (filled.number ? provenance.number : provenance.street) : "target";
    // only "filled" when it says more than the target's own address
    if (fromOther && address.toLowerCase() !== own?.address.toLowerCase()) filled.address = address;
  }
  const circles = dedupeCircles([
    ...(listingCircle(target) ? [listingCircle(target, target.portal ?? "target")!] : []),
    ...confident.flatMap((m) => { const c = listingCircle(candidates[m.index], portalName(candidates[m.index], m.index)); return c ? [c] : []; }),
  ]);
  return { values: values as MergedValues, filled: filled as MergedValues, provenance, conflicts, circles };
}

// ---------- public metadata extraction ----------
const decodeEntities = (s: string) =>
  s.replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos|nbsp|euro);/gi, (m, e: string) => {
    const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", euro: "€" };
    if (e[0] !== "#") return named[e.toLowerCase()] ?? m;
    const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
  });

/** "249.900" / "249,900.00" / 249900 -> 249900. */
export function num(v: unknown): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v !== "string") return undefined;
  let s = v.replace(/[^\d.,]/g, "");
  if (!s) return undefined;
  s = s.replace(/[.,](?=\d{3}(\D|$))/g, "").replace(",", ".");
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
}

type Node = Record<string, unknown>;
const isNode = (x: unknown): x is Node => !!x && typeof x === "object" && !Array.isArray(x);
const str = (v: unknown) => (typeof v === "string" && v.trim() ? decodeEntities(v.trim()) : undefined);

/** Fields from schema.org JSON-LD (any nesting / @graph). First value found wins. Pure. */
export function fromJsonLd(json: unknown): PortalListing {
  const out: PortalListing = {};
  const set = <K extends keyof PortalListing>(k: K, v: PortalListing[K] | undefined) => { if (v !== undefined && out[k] === undefined) out[k] = v; };
  let seen = 0;
  const walk = (n: unknown, depth: number) => {
    if (depth > 8 || ++seen > 2000) return;
    if (Array.isArray(n)) return n.forEach((x) => walk(x, depth + 1));
    if (!isNode(n)) return;
    const type = String(n["@type"] ?? "");
    if (/BreadcrumbList|WebSite/i.test(type)) return;
    if (/RealEstateAgent|Organization/i.test(type)) { set("agency", str(n.name)); return; } // its address is the agency's office
    set("priceEur", num(n.price));
    set("areaM2", num(isNode(n.floorSize) ? n.floorSize.value : n.floorSize));
    set("rooms", num(n.numberOfBedrooms ?? n.numberOfRooms));
    set("bathrooms", num(n.numberOfBathroomsTotal ?? n.numberOfFullBathrooms));
    set("floor", str(n.floorLevel));
    if (isNode(n.address)) {
      set("address", str(n.address.streetAddress));
      set("postalCode", str(n.address.postalCode));
    }
    if (isNode(n.geo)) {
      set("lat", Number(n.geo.latitude) || undefined);
      set("lon", Number(n.geo.longitude) || undefined);
    }
    const images = (Array.isArray(n.image) ? n.image : [n.image]).map((i) => str(isNode(i) ? i.url ?? i.contentUrl : i)).filter((x): x is string => !!x);
    if (images.length) set("photoUrls", images.slice(0, 8));
    for (const key of ["seller", "offeredBy", "provider", "broker"]) if (isNode(n[key])) set("agency", str((n[key] as Node).name));
    for (const [k, v] of Object.entries(n)) if (!["address", "seller", "offeredBy", "provider", "broker", "publisher", "author"].includes(k)) walk(v, depth + 1);
  };
  walk(json, 0);
  return out;
}

/** Facts printed in free title / description text. Pure. */
export function fromText(text: string): PortalListing {
  const price = /(\d{1,3}(?:[.\s]\d{3})+|\d{5,8})\s*€|€\s*(\d{1,3}(?:[.,]\d{3})+|\d{5,8})/.exec(text);
  const area = /(\d{2,4})\s*(?:m²|m2\b|metros cuadrados|metres quadrats)/i.exec(text);
  const rooms = /(\d{1,2})\s*(?:hab\b|hab\.|habitaci|habitacions|dormitorio|bedroom)/i.exec(text);
  const baths = /(\d{1,2})\s*(?:baños?|banys?|bathrooms?)(?!\p{L})/iu.exec(text);
  return {
    priceEur: price ? num(price[1] ?? price[2]) : undefined,
    areaM2: area ? Number(area[1]) : undefined,
    rooms: rooms ? Number(rooms[1]) : undefined,
    bathrooms: baths ? Number(baths[1]) : undefined,
  };
}

const merge = (...parts: PortalListing[]): PortalListing => {
  const out: Record<string, unknown> = {};
  for (const p of parts) for (const [k, v] of Object.entries(p)) if (v !== undefined && v !== "" && out[k] === undefined) out[k] = v;
  return out as PortalListing;
};

/**
 * Habitaclia's embedded window.__INITIAL_PROPS__ JSON > JSON-LD > OpenGraph / meta > title text. Pure.
 * The embedded JSON goes first because it has the house number, pin, build year and energy figures that the JSON-LD strips.
 */
export function parseListingHtml(html: string, url: string): PortalListing {
  const embedded = isHabitacliaUrl(url) || html.includes("__INITIAL_PROPS__") ? parseHabitacliaHtml(html, url) : undefined;
  const habitaclia: PortalListing = embedded?.ok ? toPortalListing(embedded) : {};
  const meta: Record<string, string> = {};
  for (const m of html.matchAll(/<meta\s[^>]*>/gi)) {
    const key = /(?:property|name)\s*=\s*["']([^"']+)["']/i.exec(m[0])?.[1]?.toLowerCase();
    const content = /content\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(m[0]);
    if (key && content && !(key in meta)) meta[key] = decodeEntities(content[1] ?? content[2]);
  }
  const lds: PortalListing[] = [];
  for (const m of html.matchAll(/<script[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      lds.push(fromJsonLd(JSON.parse(m[1])));
    } catch {
      /* malformed block */
    }
  }
  const title = meta["og:title"] ?? str(/<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1]);
  const description = meta["og:description"] ?? meta.description;
  const canonical = /<link\s[^>]*rel\s*=\s*["']canonical["'][^>]*href\s*=\s*["']([^"']+)["']/i.exec(html)?.[1];
  const og: PortalListing = {
    title,
    description,
    priceEur: num(meta["product:price:amount"] ?? meta["og:price:amount"]),
    lat: Number(meta["place:location:latitude"]) || undefined,
    lon: Number(meta["place:location:longitude"]) || undefined,
    photoUrls: meta["og:image"] ? [meta["og:image"]] : undefined,
  };
  return merge(habitaclia, ...lds, og, fromText(`${title ?? ""} ${description ?? ""}`), { url: canonical && !urlProblem(canonical) ? canonical : url, portal: portalFromUrl(url) });
}

export interface MetadataResult {
  url: string;
  ok: boolean;
  reason?: string;
  listing?: PortalListing;
}

const CHALLENGE = /captcha-delivery|g-recaptcha|h-captcha|cf-challenge|cf-turnstile|datadome|px-captcha|are you (a )?human/i;

/** Read ONE public listing page's metadata. Fails cleanly: refusals are reported, never worked around. */
export async function fetchListingMetadata(url: string, budget?: Budget, robotsCache = new Map<string, string | null>()): Promise<MetadataResult> {
  const bad = urlProblem(url);
  if (bad) return { url, ok: false, reason: bad };
  const u = new URL(url);
  const habitaclia = isHabitacliaUrl(url);
  let robots = robotsCache.get(u.origin);
  if (robots === undefined) {
    if (habitaclia) {
      // Habitaclia answers 403 to the honest bot User-Agent, so its robots.txt and pages are read with browser headers (habitaclia.ts)
      const h = await habitacliaRobots(u.origin, { budget });
      if (h === "budget") return { url, ok: false, reason: "subrequest budget reached" };
      robots = h;
    } else {
      const r = await safeFetch(`${u.origin}/robots.txt`, { budget, maxBytes: 500_000 });
      if (r.reason === "budget") return { url, ok: false, reason: "subrequest budget reached" };
      robots = r.ok ? new TextDecoder().decode(r.bytes) : r.reason === "not-found" ? "" : null;
    }
    robotsCache.set(u.origin, robots);
  }
  if (robots === null) return { url, ok: false, reason: `${u.hostname} refused or failed to serve robots.txt — page not fetched` };
  if (!robotsAllows(robots, u.pathname + u.search)) return { url, ok: false, reason: `${u.hostname} robots.txt disallows automated access to this page` };
  if (habitaclia) {
    const res = await fetchHabitacliaListing(url, { budget, robotsTxt: robots });
    if (!res.html || res.reason === "blocked" || res.reason === "robots") return { url, ok: false, reason: res.detail ?? res.reason };
    const listing = parseListingHtml(res.html, res.finalUrl ?? url);
    if (CHALLENGE.test(res.html) && !listing.priceEur && !res.listing?.ok) return { url, ok: false, reason: `${u.hostname} served a bot-check page; not bypassed — supply the listing fields yourself` };
    return { url, ok: true, listing };
  }
  const res = await safeFetch(url, { budget, maxBytes: 2_500_000, accept: "text/html" });
  if (!res.ok) return { url, ok: false, reason: res.reason === "blocked" ? `${u.hostname} refused automated access (${res.detail}); not retried — supply the listing fields yourself` : res.detail ?? res.reason };
  if (robotsAllows(robots, new URL(res.url).pathname) === false) return { url, ok: false, reason: "redirected to a page robots.txt disallows" };
  const html = new TextDecoder().decode(res.bytes);
  const listing = parseListingHtml(html, res.url);
  if (CHALLENGE.test(html) && !listing.priceEur) return { url, ok: false, reason: `${u.hostname} served a bot-check page; not bypassed — supply the listing fields yourself` };
  return { url, ok: true, listing };
}

// ---------- orchestration ----------
export const MAX_CANDIDATES = 30;
export const MAX_METADATA_FETCHES = 4;
export const MAX_PHOTO_FETCHES = 8;
const PHOTOS_PER_LISTING = 3;
const MAX_INLINE_PHOTOS = 12;

export interface MatchOptions {
  budget?: Budget;
  fetchMetadata?: boolean; // read public pages of target/candidates that only have a URL
  fetchPhotos?: boolean; // download photoUrls to hash them
  keepFree?: number; // requests to leave for the caller
}

export async function matchCrossPortal(targetIn: PortalListing, candidatesIn: PortalListing[], opts: MatchOptions = {}): Promise<CrossPortalResult> {
  const budget = opts.budget ?? new Budget();
  const keepFree = opts.keepFree ?? 0;
  const warnings: string[] = [];
  if (candidatesIn.length > MAX_CANDIDATES) warnings.push(`Only the first ${MAX_CANDIDATES} of ${candidatesIn.length} cross-portal candidates were compared.`);
  let target = { ...targetIn };
  const candidates = candidatesIn.slice(0, MAX_CANDIDATES).map((c) => ({ ...c, portal: c.portal ?? portalFromUrl(c.url) }));

  if (opts.fetchMetadata) {
    const robots = new Map<string, string | null>();
    let used = 0;
    // A Habitaclia page also carries the street + number, pin, build year and energy figures, so it is read when any of them is missing.
    const thinHabitaclia = (l: PortalListing) => {
      const a = addressOf(l);
      return !a?.street || !a.number || l.lat === undefined || (l.lon ?? l.lng) === undefined || l.yearBuilt === undefined || l.energyLetter === undefined;
    };
    const thin = (l: PortalListing) =>
      !!l.url && (l.priceEur === undefined || (l.areaM2 === undefined && l.usableM2 === undefined) || (isHabitacliaUrl(l.url) && thinHabitaclia(l)));
    for (const l of [target, ...candidates].filter(thin)) {
      if (used++ >= MAX_METADATA_FETCHES || budget.remaining <= keepFree + 1) {
        warnings.push("Page-metadata fetch limit reached; remaining URLs were compared with the supplied fields only.");
        break;
      }
      const r = await fetchListingMetadata(l.url!, budget, robots);
      if (r.ok) Object.assign(l, merge(l, r.listing!));
      else warnings.push(`Metadata not read for ${l.url}: ${r.reason}`);
    }
  }

  let fetched = 0;
  let inline = 0;
  let photoFailures = 0;
  const prints = async (l: PortalListing): Promise<PhotoPrint[]> => {
    const out: PhotoPrint[] = (l.photoHashes ?? []).filter(isHash).map((h) => ({ dhash: h.toLowerCase() }));
    for (const b64 of (l.photoBase64 ?? []).slice(0, PHOTOS_PER_LISTING)) {
      if (inline++ >= MAX_INLINE_PHOTOS || b64.length > 800_000) continue;
      try {
        const p = await printFromBytes(Uint8Array.from(atob(b64.replace(/^data:[^,]*,/, "")), (c) => c.charCodeAt(0)));
        if (p) out.push(p);
      } catch {
        photoFailures++;
      }
    }
    for (const url of (l.photoUrls ?? []).slice(0, PHOTOS_PER_LISTING)) {
      const urlKey = urlFingerprint(url);
      let print: PhotoPrint | undefined;
      if (opts.fetchPhotos && fetched < MAX_PHOTO_FETCHES && budget.remaining > keepFree) {
        fetched++;
        const r = await safeFetch(url, { budget, maxBytes: 600_000, accept: "image/jpeg,image/png" });
        print = r.ok ? await printFromBytes(r.bytes!) : undefined;
        if (!print) photoFailures++;
      }
      if (print || urlKey) out.push({ ...print, urlKey });
    }
    return out;
  };

  const targetPhotos = await prints(target);
  const matches: ListingMatch[] = [];
  for (let i = 0; i < candidates.length; i++) matches.push({ index: i, ...scoreMatch(target, candidates[i], targetPhotos, targetPhotos.length ? await prints(candidates[i]) : []) });
  if (photoFailures) warnings.push(`${photoFailures} photo(s) could not be fetched or decoded (portals often block direct image access; WebP is not decoded) — matched on other facts.`);
  matches.sort((a, b) => b.probability - a.probability || a.index - b.index);
  const leak = leakedAddress(target, candidates, matches);
  const merged = mergeCrossPortalClues(target, candidates, matches);
  return {
    matches, leakedAddress: leak.leaked, addressClues: leak.clues, warnings: [...warnings, ...leak.warnings],
    ...(Object.keys(merged.filled).length || merged.conflicts.length ? { mergedClues: merged } : {}),
    ...(merged.circles.length ? { circleTightening: tighteningOf(merged.circles, selectCircles(merged.circles)) } : {}),
  };
}
