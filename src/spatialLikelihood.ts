// Spatial likelihood map: places NAMED in the listing text (metro / FGC / tram / bus, markets, parks, plazas, hospitals,
// schools, supermarkets, landmarks) are resolved to coordinates, and every candidate is scored by estimated walking
// distance to them.
//
// Resolution order: local transit.json.gz (free) -> Nominatim (≤ MAX_NOMINATIM, ≥1.1 s apart, cached) -> one batched
// Overpass query (bus lines, supermarket brands and anything Nominatim missed). All bounded to Barcelona, all charged to
// the request Budget, and every failure just leaves that place unscored.
import { Budget, BudgetExceededError, getText } from "./http.js";
import { cached } from "./cache.js";
import { distanceM } from "./geo.js";
import { deaccent, CandidateBuilding, setExtraEvidence } from "./findListing.js";
import { resolvePoi, splitPlaceName, transitLoaded, PoiConstraint, WALK_M_PER_MIN } from "./poi.js";

/** Street-network walking distance ≈ 1.28 × straight line (between Euclidean and the Manhattan worst case). */
export const NETWORK_FACTOR = 1.28;
export const walkingM = (straightM: number) => straightM * NETWORK_FACTOR;

export const BCN_BBOX = { south: 41.32, west: 2.05, north: 41.47, east: 2.23 };
export const inBarcelona = (lat: number, lon: number) => lat >= BCN_BBOX.south && lat <= BCN_BBOX.north && lon >= BCN_BBOX.west && lon <= BCN_BBOX.east;

export type PlaceType = "metro" | "fgc" | "rail" | "tram" | "bus" | "market" | "park" | "plaza" | "hospital" | "school" | "supermarket" | "landmark" | "amenity";
export type Cue = "walk" | "next" | "near" | "mentioned";

export interface NamedPlace {
  name: string;
  type: PlaceType;
  cue: Cue;
  minutes?: number;
  maxWalkM: number; // walking distance the text implies
  lines?: string[]; // bus lines
  listItem?: boolean; // further name of a list ("metro X, Y"): kept only if the transit data knows it
}

export interface Anchor extends NamedPlace {
  points: { lat: number; lon: number }[];
  source: "transit" | "nominatim" | "overpass";
}

const WALK_LIMIT: Record<Exclude<Cue, "walk">, number> = { next: 200, near: 500, mentioned: 850 };
export const MAX_PLACES = 6;
export const MAX_NOMINATIM = 3;

const KINDS: [string, PlaceType][] = [
  ["mercat|mercado|market", "market"],
  ["parc|parque|park|jardins|jardines|jard[ií]", "park"],
  ["pla[cç]a|plaza", "plaza"],
  ["hospital|cap", "hospital"],
  ["escola|escuela|colegio|col·legi|institut[o]?|universitat|universidad", "school"],
  ["biblioteca|centro comercial|centre comercial|poliesportiu|polideportivo", "amenity"],
];
const NAME = String.raw`(?:(?:de\s+la|de\s+les|de\s+los|dels|del|de|d['’]|la|les|el|els|l['’])\s*)*\p{Lu}[\p{L}'’·-]*(?:\s+(?:(?:de\s+la|de\s+les|del|dels|de|d['’]|i|y|la|el)\s*)?\p{Lu}[\p{L}'’·-]*){0,3}`;
/** Make the lower-case letters of a pattern match either case (existing [classes] are widened, escapes left alone). */
const anyCase = (alt: string) =>
  alt.replace(/\[([^\]]*)\]|\\.|\p{Ll}/gu, (m, cls: string | undefined) =>
    cls !== undefined ? `[${cls}${cls.toUpperCase()}]` : m.startsWith("\\") ? m : `[${m}${m.toUpperCase()}]`);
const TYPED = KINDS.map(([alt, type]) => ({ type, re: new RegExp(String.raw`(?<![\p{L}])(?:${anyCase(alt)})\s+${NAME}`, "gu") }));
const LANDMARKS = /(?<![\p{L}])(Sagrada Fam[ií]lia|Park G[uü]ell|Camp Nou|Arc de Triomf|Torre Gl[oò]ries|Torre Agbar|Casa Batll[oó]|La Pedrera)(?![\p{L}])/gu;
const SUPERMARKETS = /(?<![\p{L}])(Mercadona|Bonpreu|Caprabo|Condis|Lidl|Aldi|Consum|Ametller Origen)(?![\p{L}])/gu;
// a transit word, a line code ("L5"), or both ("metro L5"), then the station name
const TRANSIT_WORD = anyCase("metro|estaci[oó]n?(?:\\s+de\\s+metro)?|parada(?:\\s+de)?\\s+(?:metro|tram|tranv[ií]a)|tram|tramvia|tranv[ií]a|fgc|ferrocarrils|rodalies|cercan[ií]as|renfe");
const LINE_CODES = String.raw`L\d{1,2}[NS]?(?:\s*(?:y|i|and|,|\/)\s*L\d{1,2}[NS]?)*`;
const RAIL = new RegExp(
  String.raw`(?<![\p{L}\p{N}])((?:${TRANSIT_WORD})(?:\s+${LINE_CODES})?|${LINE_CODES})(?![\p{L}\p{N}])\s*(?:\(\s*L[\dNS,/ ]+\)\s*)?(?:(?:${anyCase("de|del")})\s+)?(${NAME})(?![\p{N}])`,
  "gu",
);
const LIST_ITEM = new RegExp(String.raw`(?:\s*,\s*|\s+(?:y|i|and|e)\s+)(?:(?:de|del)\s+)?(${NAME})`, "yu");
const LINE = String.raw`(?:[HVDNhvdn]\d{1,2}|\d{1,3})(?![\d\p{L}]|\s*(?:min|m\b|metros))`;
const BUS = new RegExp(String.raw`(?<![\p{L}])(?:auto)?bus(?:es|os)?\s*(?:l[ií]neas?|l[ií]ni(?:a|es)|lines?)?\s*:?\s*(${LINE}(?:\s*(?:,|y|i|and|\/|-)\s*${LINE})*)`, "giu");

const WALK_CUE = /(\d{1,2})\s*(?:min(?:ute)?s?\.?|minutos?|minuts?|')\s*(?:(?:walk(?:ing)?|a pie|andando|caminando|a peu|caminant)\s+)?(?:(?:from|to|de|del|d['’]|a)\s+)?(?:(?:the|el|la)\s+)?$/i;
const NEXT_CUE = /(?:next to|beside|junto al?|al costat (?:de|del|d['’]))\s*(?:(?:the|el|la)\s+|l['’]\s*)?$/i;
const NEAR_CUE = /(?:near|close to|cerca del?|pr[oó]xim[oa]? al?|a prop (?:de|del|d['’])|prop de(?:l)?|a un paso de|a dos pasos de)\s*(?:(?:the|el|la)\s+|l['’]\s*)?$/i;

/** The walking / proximity cue just before position `idx`. */
function cueBefore(text: string, idx: number): { cue: Cue; minutes?: number; maxWalkM: number } {
  const before = text.slice(Math.max(0, idx - 60), idx)
    .replace(/(?:metro|estaci[oó]n?(?:\s+de\s+metro)?|parada|L\d{1,2})\s+(?:de\s+)?$/i, ""); // "5 min del metro X"
  const w = WALK_CUE.exec(before);
  if (w) return { cue: "walk", minutes: Number(w[1]), maxWalkM: Number(w[1]) * WALK_M_PER_MIN };
  const cue: Cue = NEXT_CUE.test(before) ? "next" : NEAR_CUE.test(before) ? "near" : "mentioned";
  return { cue, maxWalkM: WALK_LIMIT[cue as "next" | "near" | "mentioned"] };
}

export const coreName = (s: string) =>
  deaccent(s).toLowerCase().replace(/[^a-z0-9]+/g, " ")
    .replace(/\b(mercat|mercado|market|parc|parque|park|jardins|jardines|placa|plaza|metro|estacio|estacion|de|del|dels|la|les|el|els|l|d)\b/g, " ")
    .replace(/\s+/g, " ").trim();

/** Named places in Spanish / Catalan / English listing text. Pure, deterministic. */
export function extractPlaces(text: string | undefined): NamedPlace[] {
  if (!text) return [];
  const found: (NamedPlace & { at: number; end: number })[] = [];
  const add = (name: string, type: PlaceType, at: number, end: number, extra: Partial<NamedPlace> = {}) => {
    if (found.some((p) => at < p.end && end > p.at)) return;
    found.push({ name: name.replace(/\s+/g, " ").replace(/[.,;:]+$/, "").trim(), type, at, end, ...cueBefore(text, at), ...extra });
  };
  // known landmarks first ("Park Güell" is not just any park), then typed amenities ("Mercat del Clot")
  for (const m of text.matchAll(LANDMARKS)) add(m[1], "landmark", m.index!, m.index! + m[0].length);
  for (const { type, re } of TYPED) for (const m of text.matchAll(re)) add(m[0], type, m.index!, m.index! + m[0].length);
  for (const m of text.matchAll(RAIL)) {
    const k = m[1].toLowerCase();
    const type: PlaceType = /tram|tranv/.test(k) ? "tram" : /fgc|ferroc/.test(k) ? "fgc" : /rodal|cercan|renfe/.test(k) ? "rail" : "metro";
    add(m[2], type, m.index!, m.index! + m[0].length);
    LIST_ITEM.lastIndex = m.index! + m[0].length;
    for (let item = LIST_ITEM.exec(text); item; item = LIST_ITEM.exec(text))
      add(item[1], type, item.index, item.index + item[0].length, { listItem: true });
  }
  for (const m of text.matchAll(SUPERMARKETS)) add(m[1], "supermarket", m.index!, m.index! + m[0].length);
  const lines = [...text.matchAll(BUS)].flatMap((m) => m[1].toUpperCase().match(/[HVDN]?\d{1,3}/g) ?? []);
  const out: NamedPlace[] = found.sort((a, b) => a.at - b.at).map(({ at: _a, end: _e, ...p }) => p);
  if (lines.length) {
    const uniq = [...new Set(lines)].slice(0, 4);
    out.push({ name: `bus ${uniq.join("/")}`, type: "bus", cue: "near", maxWalkM: WALK_LIMIT.near, lines: uniq });
  }
  const seen = new Set<string>();
  const rank: Record<Cue, number> = { walk: 0, next: 1, near: 2, mentioned: 3 };
  return out.filter((p) => { const k = coreName(p.name) || p.name; if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((a, b) => rank[a.cue] - rank[b.cue])
    .slice(0, MAX_PLACES);
}

// Street names ("calle Marina", "Rambla de Guipúscoa"): not scored by the spatial map, used to narrow the radius search.
const STREET_WORD = anyCase("carrer|calle|c\\/|avinguda|avenida|avda\\.?|av\\.|passeig|paseo|pg\\.|rambla|ronda|travessera|travesera|passatge|pasaje|gran\\s+via");
const STREET = new RegExp(String.raw`(?<![\p{L}])(?:${STREET_WORD})\s*(?:(?:de\s+la|de\s+les|del|dels|de|d['’])\s*)?${NAME}`, "gu");

/** Streets named in the listing text, with the cue before each. Pure. */
export function extractStreets(text: string | undefined): { name: string; cue: Cue; minutes?: number }[] {
  if (!text) return [];
  const out = new Map<string, { name: string; cue: Cue; minutes?: number }>();
  for (const m of text.matchAll(STREET)) {
    const name = m[0].replace(/\s+/g, " ").trim();
    const { cue, minutes } = cueBefore(text, m.index!);
    if (!out.has(name.toLowerCase())) out.set(name.toLowerCase(), { name, cue, ...(minutes ? { minutes } : {}) });
  }
  return [...out.values()].slice(0, 3);
}

// ---------- resolution ----------
export const OSM = { nominatimGapMs: 1100 };
const NOMINATIM = "https://nominatim.openstreetmap.org/search";
const OVERPASS = "https://overpass-api.de/api/interpreter";

let nextSlot = 0;
async function politeGap() {
  const now = Date.now();
  const slot = Math.max(now, nextSlot);
  nextSlot = slot + OSM.nominatimGapMs;
  if (slot > now) await new Promise((r) => setTimeout(r, slot - now));
}

/** Nominatim search bounded to Barcelona. Throws on network / HTTP errors. */
export async function nominatim(query: string, budget: Budget, limit = 5): Promise<{ lat: number; lon: number; type?: string }[]> {
  const b = BCN_BBOX;
  const url = `${NOMINATIM}?${new URLSearchParams({ q: query, format: "jsonv2", limit: String(limit), viewbox: `${b.west},${b.north},${b.east},${b.south}`, bounded: "1" })}`;
  return cached(`nominatim:${url}`, async () => {
    await politeGap();
    const rows = JSON.parse(await getText(url, 8000, budget, { maxRetries: 0 })) as { lat: string; lon: string; type?: string }[];
    return rows.map((r) => ({ lat: Number(r.lat), lon: Number(r.lon), type: r.type })).filter((p) => inBarcelona(p.lat, p.lon));
  });
}

const reEsc = (s: string) => s.replace(/[^\p{L}\p{N} ]/gu, ".").slice(0, 60);

export function overpassQuery(places: NamedPlace[], box = BCN_BBOX): string {
  const bb = `(${box.south},${box.west},${box.north},${box.east})`;
  const parts = places.map((p) =>
    p.type === "bus"
      ? p.lines!.map((l) => `node["highway"="bus_stop"]["route_ref"~"(^|;) ?${l}($|;)"]${bb};`).join("")
      : p.type === "supermarket"
        ? `nwr["shop"="supermarket"]["name"~"${reEsc(p.name)}",i]${bb};`
        : `nwr["name"~"${reEsc(p.name)}",i]${bb};`);
  return `[out:json][timeout:8];(${parts.join("")});out center 200;`;
}

interface OsmEl { lat?: number; lon?: number; center?: { lat: number; lon: number }; tags?: Record<string, string> }

export function matchOverpass(place: NamedPlace, els: OsmEl[]): { lat: number; lon: number }[] {
  const want = deaccent(place.name).toLowerCase();
  return els
    .filter((e) =>
      place.type === "bus"
        ? e.tags?.highway === "bus_stop" && (e.tags.route_ref ?? "").toUpperCase().split(/\s*;\s*/).some((l) => place.lines!.includes(l))
        : deaccent(e.tags?.name ?? "").toLowerCase().includes(want))
    .map((e) => ({ lat: e.lat ?? e.center?.lat ?? NaN, lon: e.lon ?? e.center?.lon ?? NaN }))
    .filter((p) => inBarcelona(p.lat, p.lon));
}

const TRANSIT_TYPES: PlaceType[] = ["metro", "fgc", "rail", "tram", "landmark"];

function fromTransit(p: NamedPlace): { lat: number; lon: number }[] {
  if (p.type === "bus") return [];
  const exactName = (s: string) => deaccent(s).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  if (!TRANSIT_TYPES.includes(p.type)) {
    // an amenity only resolves to a landmark of the same full name ("Hospital de Sant Pau"), never to the metro stop sharing a word
    return resolvePoi(p.name).filter((t) => t.type === "landmark" && exactName(t.name) === exactName(p.name));
  }
  return resolvePoi(p.name);
}

export async function resolvePlaces(places: NamedPlace[], budget: Budget, opts: { keepFree?: number; around?: { lat: number; lon: number }[]; maxNominatim?: number; overpass?: boolean } = {}): Promise<{ anchors: Anchor[]; unresolved: NamedPlace[]; warnings: string[] }> {
  const keepFree = opts.keepFree ?? 0;
  const anchors: Anchor[] = [];
  const warnings: string[] = [];
  let pending: NamedPlace[] = [];
  // conjoined names ("Sagrera y Fabra i Puig") become one place each
  const split = places.flatMap((p) => (TRANSIT_TYPES.includes(p.type) && !fromTransit(p).length ? splitPlaceName(p.name).map((name) => ({ ...p, name })) : [p]));
  for (const { listItem, ...p } of split) {
    const pts = fromTransit(p);
    if (pts.length) anchors.push({ ...p, points: pts.map(({ lat, lon }) => ({ lat, lon })), source: "transit" });
    else if (!listItem) pending.push(p);
  }
  let used = 0;
  let down = false;
  const missed: NamedPlace[] = [];
  for (const p of pending) {
    if (p.type === "bus" || p.type === "supermarket" || down || used >= (opts.maxNominatim ?? MAX_NOMINATIM) || budget.remaining <= keepFree) { missed.push(p); continue; }
    used++;
    try {
      const pts = await nominatim(`${p.name}, Barcelona`, budget, 3);
      if (pts.length) anchors.push({ ...p, points: [pts[0]], source: "nominatim" });
      else missed.push(p);
    } catch (e) {
      if (!(e instanceof BudgetExceededError)) warnings.push("OpenStreetMap Nominatim unavailable or rate-limited — some named places were not located.");
      down = true;
      missed.push(p);
    }
  }
  pending = missed;
  if (opts.overpass !== false && pending.length && budget.remaining > keepFree) {
    let box = BCN_BBOX;
    if (opts.around?.length) {
      // bus stops / supermarkets repeat all over town: only those around the candidates matter
      const lats = opts.around.map((a) => a.lat), lons = opts.around.map((a) => a.lon);
      box = { south: Math.min(...lats) - 0.01, north: Math.max(...lats) + 0.01, west: Math.min(...lons) - 0.013, east: Math.max(...lons) + 0.013 };
    }
    const q = overpassQuery(pending, box);
    try {
      const els = await cached(`overpass:${q}`, async () => (JSON.parse(await getText(`${OVERPASS}?${new URLSearchParams({ data: q })}`, 10000, budget, { maxRetries: 0 })) as { elements?: OsmEl[] }).elements ?? []);
      const still: NamedPlace[] = [];
      for (const p of pending) {
        const pts = matchOverpass(p, els);
        if (pts.length) anchors.push({ ...p, points: pts, source: "overpass" });
        else still.push(p);
      }
      pending = still;
    } catch (e) {
      if (!(e instanceof BudgetExceededError)) warnings.push("OpenStreetMap Overpass unavailable or rate-limited — some named places were not located.");
    }
  }
  return { anchors, unresolved: pending, warnings };
}

// ---------- scoring (pure) ----------
export interface AnchorFit { name: string; walkM: number; minutes: number; fit: number }
export interface SpatialFit { likelihood: number; logOdds: number; anchors: AnchorFit[] }

const LR_AT_FIT: Record<Cue, [number, number]> = { walk: [3, 0.3], next: [3.5, 0.3], near: [2.5, 0.4], mentioned: [1.5, 0.65] }; // [LR inside, LR far outside]

export function scoreSpatial(anchors: Anchor[], lat: number, lon: number): SpatialFit {
  let logOdds = 0;
  let lik = 1;
  const out: AnchorFit[] = [];
  for (const a of anchors) {
    const walk = walkingM(Math.min(...a.points.map((p) => distanceM(lat, lon, p.lat, p.lon))));
    const over = Math.max(0, walk - a.maxWalkM);
    const fit = Math.exp(-((over / (0.4 * a.maxWalkM)) ** 2)); // 1 inside the claim, smooth decay outside
    const [hi, lo] = LR_AT_FIT[a.cue];
    logOdds += Math.log(lo) + (Math.log(hi) - Math.log(lo)) * fit;
    lik *= 0.05 + 0.95 * fit;
    out.push({ name: a.name, walkM: Math.round(walk), minutes: Math.round((walk / WALK_M_PER_MIN) * 10) / 10, fit: Math.round(fit * 100) / 100 });
  }
  logOdds = Math.max(Math.log(0.1), Math.min(Math.log(10), logOdds));
  return { likelihood: Math.round(lik ** (1 / Math.max(1, anchors.length)) * 100) / 100, logOdds: Math.round(logOdds * 100) / 100, anchors: out };
}

export const spatialPoints = (logOdds: number) => Math.max(-12, Math.min(15, Math.round(logOdds * 6)));

/** Text constraints whose name is really part of a typed amenity ("near Parc de X" must not be read as metro "X"). */
export function shadowedByAmenity(c: PoiConstraint, places: NamedPlace[]): boolean {
  if (c.source !== "text" || !transitLoaded()) return false;
  const k = coreName(c.name);
  return !!k && places.some((p) => ["market", "park", "hospital", "school", "amenity"].includes(p.type) && coreName(p.name).split(" ").includes(k.split(" ")[0])
    && !resolvePoi(c.name).some((t) => t.type === "landmark"));
}

export interface SpatialMap {
  method: string;
  anchors: { name: string; type: PlaceType; cue: Cue; minutes?: number; walkingRadiusM: number; straightRadiusM: number; source: string; points: { lat: number; lon: number }[]; scored: boolean }[];
  unresolved: string[];
}

/**
 * Resolve the places and add spatial evidence to the candidates (mutates). `alreadyScored` names places the older
 * walking-time step has scored, so they are mapped but not counted twice.
 */
export async function applySpatial(cands: CandidateBuilding[], places: NamedPlace[], budget: Budget, warnings: string[], alreadyScored: string[] = [], keepFree = 0): Promise<SpatialMap | undefined> {
  if (!places.length) return undefined;
  const located = cands.filter((b) => b.lat !== undefined && b.lon !== undefined);
  const around = located.slice(0, 12).map((b) => ({ lat: b.lat!, lon: b.lon! }));
  if (around.length && !around.some((a) => inBarcelona(a.lat, a.lon))) return undefined;
  const r = await resolvePlaces(places, budget, { keepFree, around });
  warnings.push(...r.warnings);
  const done = new Set(alreadyScored.map(coreName));
  const scoring = r.anchors.filter((a) => !done.has(coreName(a.name)));
  if (scoring.length) {
    for (const b of located) {
      const s = scoreSpatial(scoring, b.lat!, b.lon!);
      (b as CandidateBuilding & { spatial?: SpatialFit }).spatial = s;
      const pts = spatialPoints(s.logOdds);
      b.bestScore += pts;
      b.score = b.bestScore;
      setExtraEvidence(b, { signal: `spatial map (${s.anchors.length} named place(s))`, lr: Math.round(Math.exp(s.logOdds) * 100) / 100, logLr: s.logOdds });
      const good = s.anchors.filter((a) => a.fit >= 0.9);
      if (good.length) b.reasons = [...new Set([...(b.reasons ?? []), `walking distance fits ${good.map((a) => `${a.name} (~${a.walkM} m)`).join(", ")}`])];
    }
  }
  return {
    method: `walking distance ≈ straight line × ${NETWORK_FACTOR} at ${WALK_M_PER_MIN} m/min`,
    anchors: r.anchors.map((a) => ({
      name: a.name, type: a.type, cue: a.cue, ...(a.minutes ? { minutes: a.minutes } : {}), walkingRadiusM: a.maxWalkM,
      straightRadiusM: Math.round(a.maxWalkM / NETWORK_FACTOR), source: a.source, points: a.points.slice(0, 5), scored: !done.has(coreName(a.name)),
    })),
    unresolved: r.unresolved.map((p) => p.name),
  };
}
