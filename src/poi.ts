// Walking-time / proximity clues from listing text ("2 min from Verdaguer", "a 5 minutos andando del metro Sagrada Família",
// "near Park Güell", "a prop de la plaça Catalunya") -> distance constraints, resolved against a compact static list of
// Barcelona metro / rail / tram exits (public-data/transit.json.gz, built by `npm run build:transit` from Open Data BCN).
import { distanceM } from "./geo.js";
import { deaccent } from "./findListing.js";

export interface PoiConstraint {
  name: string; // as written in the listing ("Verdaguer")
  maxDistanceM: number; // straight-line limit used for scoring
  minutes?: number; // walking minutes claimed, if any
  kind: "walk" | "near";
  source: "text" | "explicit";
}

export interface TransitPoint {
  name: string; // "Verdaguer"
  type: "metro" | "rail" | "tram" | "fgc" | "landmark" | string;
  lat: number;
  lon: number;
  exit?: string; // "Bailèn" — an individual street entrance
}

/** Typical walking speed 80 m/min; real routes are ~25 % longer than straight lines, so a straight-line radius is 64 m/min. */
export const WALK_M_PER_MIN = 80;
export const DETOUR_FACTOR = 1.25;
export const straightLineForMinutes = (min: number) => Math.round((min * WALK_M_PER_MIN) / DETOUR_FACTOR);
/** "near X" without a time: 400 m; "next to X": 150 m. */
export const NEAR_M = 400;
export const NEXT_TO_M = 150;

// ---------- parser ----------
// Keyword regexes are case-insensitive and end right before the place name; the name itself is then read with a
// case-SENSITIVE sticky regex (capitalised words), so "2 min from Verdaguer and the supermarket" stops after "Verdaguer".
const NAME_AT = /(?:(?:metro|estaci[oó]n?|parada|station|parc|parque|plaza|pla[cç]a|passeig|paseo)\s+)?(?:(?:de\s+la|del|de|d['’])\s*)?(\p{Lu}[\p{L}'’-]*(?:\s+(?:(?:de|del|de\s+la|d['’]|i|y|la|el|los|les|las|of|the)\s+)?\p{Lu}[\p{L}'’-]*){0,3})/uy;
const TYPE_PREFIX = /^(metro|estaci[oó]n?|parada|station)\s+(?:de\s+)?/i;

const THE = String.raw`(?:the\s+|el\s+|la\s+|l['’]\s*)?`;
const FROM = String.raw`(?:from|to|away\s+from|de|del|d['’]|a\s+pie\s+de|andando\s+de|caminando\s+de|a\s+peu\s+de|walk\s+to)\s+`;
const MIN = String.raw`(\d{1,2})\s*(?:min(?:ute)?s?\.?|minutos?|minuts?|')\s*`;
const WALKWORDS = String.raw`(?:(?:walk(?:ing)?|a\s+pie|andando|caminando|a\s+peu|caminant)\s+)?(?:distance\s+)?`;

const KW_MINUTES = new RegExp(`${MIN}${WALKWORDS}${FROM}${THE}`, "giu");
const KW_METERS = new RegExp(String.raw`(\d{2,4})\s*(?:m|metros|metres|meters)\s+(?:from|de|del|d['’]|a)\s+${THE}`, "giu");
const KW_NEAR = new RegExp(String.raw`(?:^|[^\p{L}])(near|close\s+to|next\s+to|beside|cerca\s+del?|junto\s+al?|pr[oò]xim[oa]?\s+al?|a\s+prop\s+d(?:e|el|els)|prop\s+d(?:e|el)|al\s+costat\s+d(?:e|el|els))\s+${THE}`, "giu");
const KW_METRO = /(?:^|[^\p{L}])(?:metro|estaci[oó]n?\s+de\s+metro)\s+(?:de\s+)?/giu;

function nameAfter(text: string, idx: number): string | undefined {
  NAME_AT.lastIndex = idx;
  const m = NAME_AT.exec(text);
  const n = m?.[1]?.replace(TYPE_PREFIX, "").replace(/[.,;:)]+$/, "").trim();
  return n || undefined;
}

const NOT_A_PLACE = /^(the|la|el|los|las|a|an|un|una|metro|barcelona|bcn|center|centre|centro|city|beach|playa|platja|sea|mar)$/i;

/** Extract proximity constraints from free text. Pure, deterministic, de-duplicated by place name (tightest limit wins). */
export function parsePoiText(text: string | undefined): PoiConstraint[] {
  if (!text) return [];
  const out = new Map<string, PoiConstraint>();
  const add = (name: string | undefined, c: Omit<PoiConstraint, "name" | "source">) => {
    const key = name ? deaccent(name).toLowerCase() : "";
    if (!name || NOT_A_PLACE.test(key)) return;
    const prev = out.get(key);
    if (!prev || c.maxDistanceM < prev.maxDistanceM) out.set(key, { name, source: "text", ...c });
  };
  const each = (re: RegExp, f: (m: RegExpMatchArray, name: string | undefined) => void) => {
    for (const m of text.matchAll(re)) f(m, nameAfter(text, (m.index ?? 0) + m[0].length));
  };
  each(KW_MINUTES, (m, n) => add(n, { minutes: Number(m[1]), maxDistanceM: straightLineForMinutes(Number(m[1])), kind: "walk" }));
  each(KW_METERS, (m, n) => add(n, { maxDistanceM: Number(m[1]), kind: "near" }));
  each(KW_NEAR, (m, n) => add(n, { maxDistanceM: /next|beside|junto|costat/i.test(m[1]) ? NEXT_TO_M : NEAR_M, kind: "near" }));
  each(KW_METRO, (_m, n) => add(n, { maxDistanceM: NEAR_M, kind: "near" }));
  return [...out.values()];
}

/** Constraint given explicitly (MCP `poi_constraints`, CLI `--near`). minutes beat metres; neither = "near" (400 m). */
export function explicitPoi(name: string, minutes?: number, distanceM?: number): PoiConstraint {
  if (minutes) return { name: name.trim(), minutes, maxDistanceM: straightLineForMinutes(minutes), kind: "walk", source: "explicit" };
  return { name: name.trim(), maxDistanceM: distanceM ?? NEAR_M, kind: "near", source: "explicit" };
}

/** Ground-floor business clues from text: "above a pharmacy", "sobre un forn", "encima de una panadería". */
export function parseShopText(text: string | undefined): string[] {
  if (!text) return [];
  const re = /(?:above|over|on\s+top\s+of|sobre|encima\s+de|damunt\s+d[e']|a\s+sobre\s+d[e']|bajo\s+la|ground\s+floor\s+(?:is\s+)?(?:a|an))\s+(?:the\s+|an?\s+|una?\s+|la\s+|el\s+|l['’]\s*)?(bakery|pharmacy|supermarket|panader[ií]a|forn|farm[aà]cia|farmacia|supermercado|supermercat|bar|restaurant(?:e)?|caf[eé]|cafeteria|banco|bank|peluquer[ií]a|perruqueria|carnicer[ií]a|carnisseria|fruter[ií]a|floristeria|librer[ií]a|llibreria)\b/giu;
  return [...new Set([...text.matchAll(re)].map((m) => m[1].toLowerCase()))];
}

// ---------- transit data ----------
let transit: TransitPoint[] = [];
/** `{ v: 1, p: [[name, type, lat, lon, exit?], ...] }` as written by build-transit, or an already expanded array. */
export function setTransitData(d: unknown) {
  transit = [];
  const list = Array.isArray(d) ? d : (d as { p?: unknown[] } | undefined)?.p;
  if (!Array.isArray(list)) return;
  for (const r of list) {
    if (Array.isArray(r)) {
      const [name, type, lat, lon, exit] = r as [string, string, number, number, string?];
      if (name && Number.isFinite(lat) && Number.isFinite(lon)) transit.push({ name, type, lat, lon, ...(exit ? { exit } : {}) });
    } else if (r && typeof r === "object") {
      const t = r as TransitPoint;
      if (t.name && Number.isFinite(t.lat) && Number.isFinite(t.lon)) transit.push(t);
    }
  }
}
export const transitLoaded = () => transit.length > 0;

const norm = (s: string) => deaccent(s).toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
const DROP = /^(estacion de |estacio de |estacion |estacio |station |metro |parada |parc |parque |plaza |placa |plaça |passeig |paseo )/;

/** All points (exits/entrances) of the place called `name`: exact name first, then word-prefix / contained match. */
export function resolvePoi(name: string): TransitPoint[] {
  const q = norm(name).replace(DROP, "").trim();
  if (!q) return [];
  const nameOf = (t: TransitPoint) => norm(t.name).replace(DROP, "");
  const exact = transit.filter((t) => nameOf(t) === q);
  if (exact.length) return exact;
  const prefix = transit.filter((t) => nameOf(t).startsWith(q + " ") || nameOf(t).startsWith(q));
  if (prefix.length) return prefix;
  return q.length >= 4 ? transit.filter((t) => nameOf(t).includes(q)) : [];
}

const CONJUNCTION = /(\s*,\s*|\s+(?:y|i|and|e)\s+)/i;

/**
 * "la Sagrera y Fabra i Puig" -> ["la Sagrera", "Fabra i Puig"]. A name that resolves as a whole is never split, the longest
 * resolving run of parts wins (so "i"/"y" inside a station name survives), and nothing is split unless some part resolves.
 */
export function splitPlaceName(name: string): string[] {
  const pieces = name.split(CONJUNCTION); // [part, separator, part, separator, part]
  if (pieces.length < 3 || resolvePoi(name).length) return [name];
  const out: string[] = [];
  let found = false;
  for (let i = 0; i < pieces.length; ) {
    let j = pieces.length - 1;
    while (j > i && !resolvePoi(pieces.slice(i, j + 1).join("")).length) j -= 2;
    const part = pieces.slice(i, j + 1).join("").trim();
    found ||= resolvePoi(part).length > 0;
    if (part) out.push(part);
    i = j + 2;
  }
  return found ? out : [name];
}

export interface PoiEvaluation {
  constraint: PoiConstraint;
  resolved: boolean;
  place?: string; // resolved station / landmark name
  distanceM?: number; // from the candidate to the nearest exit
  verdict?: "within" | "near" | "outside";
}

/** Nearest-exit distance from (lat, lon) to the place; pure given the loaded transit data. */
export function evaluatePoi(c: PoiConstraint, lat: number, lon: number): PoiEvaluation {
  const pts = resolvePoi(c.name);
  if (!pts.length) return { constraint: c, resolved: false };
  let best = { d: Infinity, p: pts[0] };
  for (const p of pts) {
    const d = distanceM(lat, lon, p.lat, p.lon);
    if (d < best.d) best = { d, p };
  }
  const d = Math.round(best.d);
  const verdict = d <= c.maxDistanceM ? "within" : d <= c.maxDistanceM * 1.5 ? "near" : "outside";
  return { constraint: c, resolved: true, place: best.p.name, distanceM: d, verdict };
}

export const TRANSIT_RADIUS_M = 800;
export const TRANSIT_MAX_STOPS = 8;

export interface NearbyStop {
  name: string;
  type: string; // metro | rail | fgc | tram | funicular
  exit?: string; // the closest street entrance
  distanceM: number; // straight line to that entrance
  walkMinutes: number; // estimate: straight line × 1.25 at 80 m/min
}

/** Closest transit stops (landmarks excluded), one entry per stop name + type. Pure given the loaded transit data. */
export function nearestStops(lat: number, lon: number, radiusM = TRANSIT_RADIUS_M, max = TRANSIT_MAX_STOPS): NearbyStop[] {
  const best = new Map<string, { t: TransitPoint; d: number }>();
  for (const t of transit) {
    if (t.type === "landmark") continue;
    const d = distanceM(lat, lon, t.lat, t.lon);
    // platforms of one station are listed separately: "Plaça del Centre (Plaça del Centre (mar))"
    const name = t.name.replace(/\s*\(.*$/, "");
    const key = `${t.type}|${norm(name)}`;
    if (d <= radiusM && d < (best.get(key)?.d ?? Infinity)) best.set(key, { t: { ...t, name }, d });
  }
  return [...best.values()]
    .sort((a, b) => a.d - b.d || a.t.name.localeCompare(b.t.name))
    .slice(0, max)
    .map(({ t, d }) => ({ name: t.name, type: t.type, ...(t.exit ? { exit: t.exit } : {}), distanceM: Math.round(d), walkMinutes: Math.max(1, Math.ceil((d * DETOUR_FACTOR) / WALK_M_PER_MIN)) }));
}

/** Score + reasons for a set of constraints at one location. */
export function poiPoints(evals: PoiEvaluation[]): { pts: number; reasons: string[] } {
  let pts = 0;
  const reasons: string[] = [];
  for (const e of evals) {
    if (!e.resolved || e.distanceM === undefined) continue;
    const what = e.constraint.minutes ? `${e.constraint.minutes} min walk` : `near`;
    if (e.verdict === "within") { pts += 12; reasons.push(`${e.distanceM} m from ${e.place} (${what} claimed)`); }
    else if (e.verdict === "near") { pts += 3; reasons.push(`${e.distanceM} m from ${e.place}, a bit farther than the ${what} claimed`); }
    else pts -= 10;
  }
  return { pts, reasons };
}
