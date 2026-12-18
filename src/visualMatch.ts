// Façade imagery links + window-view / shadow cues.
//
// Imagery: Cadastre façade photo (public), Mapillary API v4 (only with MAPILLARY_ACCESS_TOKEN), Google Street View
// (viewer link; metadata lookup only with GOOGLE_MAPS_API_KEY). API keys are never put into any returned URL.
//
// Elevation: ICGC "elevacions-territorial" WMS GetFeatureInfo on the 1 m LiDAR terrain-with-buildings model
// (2021–2023, © ICGC, CC BY 4.0). One request returns every height pixel around a point, from which we read how far
// the opposite obstacle is in each compass direction and how high it rises above the claimed floor.
import { Budget, BudgetExceededError, getText } from "./http.js";
import { cached } from "./cache.js";
import { deaccent, floorCode, CandidateBuilding, setExtraEvidence } from "./findListing.js";
import { ev } from "./bayes.js";
import { facadePhotoUrl } from "./cadastre.js";
import { distanceM, bboxAround } from "./geo.js";

export const BCN_LAT = 41.39;
export const FLOOR_HEIGHT_M = 3.1;
const GROUND_FLOOR_M = 4;

export type Compass = "N" | "NE" | "E" | "SE" | "S" | "SW" | "W" | "NW";
export const BEARING: Record<Compass, number> = { N: 0, NE: 45, E: 90, SE: 135, S: 180, SW: 225, W: 270, NW: 315 };

export interface ViewCues {
  orientations: Compass[];
  morningSun?: boolean;
  afternoonSun?: boolean;
  bright?: boolean;
  openViews?: boolean;
  seaViews?: boolean;
  interior?: boolean;
  exterior?: boolean;
}

/** Claims that can be tested against heights. "interior" / "exterior" are reported only: the data cannot tell which façade a flat is on. */
export const hasViewCues = (c: ViewCues) => c.orientations.length > 0 || !!(c.morningSun || c.afternoonSun || c.bright || c.openViews || c.seaViews);

const WORDS: Record<string, Compass> = {
  norte: "N", nord: "N", north: "N", sur: "S", sud: "S", south: "S", este: "E", est: "E", east: "E", levante: "E", llevant: "E",
  oeste: "W", oest: "W", west: "W", poniente: "W", ponent: "W",
  noreste: "NE", nordeste: "NE", nordest: "NE", northeast: "NE", sureste: "SE", sudeste: "SE", sudest: "SE", southeast: "SE",
  suroeste: "SW", sudoeste: "SW", sudoest: "SW", southwest: "SW", noroeste: "NW", nordoeste: "NW", nordoest: "NW", northwest: "NW",
};
const WORD_ALT = Object.keys(WORDS).sort((a, b) => b.length - a.length).join("|");

/** "sur", "south-east", "SE", "sud-oest" -> compass code. */
export function parseCompass(s: string): Compass | undefined {
  const t = deaccent(s).toLowerCase().replace(/[\s-]+/g, "");
  if (WORDS[t]) return WORDS[t];
  const u = t.toUpperCase().replace(/O/g, "W");
  return u in BEARING ? (u as Compass) : undefined;
}

/** Orientation / light / view claims in es / ca / en text, plus an explicit orientation input. Pure. */
export function parseViewCues(text?: string, orientation?: string): ViewCues {
  const t = deaccent(text ?? "").toLowerCase().replace(/\b(nord?|sud|sur)[\s-](este|oeste|oest|est|east|west)\b/g, "$1$2").replace(/\b(north|south)[\s-](east|west)\b/g, "$1$2");
  const found = new Set<Compass>();
  const explicit = orientation ? orientation.split(/[,/+]| y | i | and /).map((x) => parseCompass(x.trim())).filter((x): x is Compass => !!x) : [];
  explicit.forEach((c) => found.add(c));
  if (!explicit.length) {
    const before = new RegExp(String.raw`(?:orientacion|orientacio|orientad[oa]|orientat|orientada|facing|faces|fachada a|facana a)\s*(?::|al|a l'|a la|a|to the|hacia el|cap al)?\s*(${WORD_ALT})\b`, "g");
    const after = new RegExp(String.raw`\b(${WORD_ALT})[\s-](?:facing|orientation)\b`, "g");
    for (const re of [before, after]) for (const m of t.matchAll(re)) found.add(WORDS[m[1]]);
  }
  const has = (re: RegExp) => re.test(t) || undefined;
  return {
    orientations: [...found],
    morningSun: has(/\b(sol de manana|sol al mati|sol de mati|sol por la manana|morning sun)\b/),
    afternoonSun: has(/\b(sol de tarde|sol de tarda|sol por la tarde|sol a la tarda|afternoon sun|evening sun)\b/),
    bright: has(/\b(muy luminos[oa]|luminosisim[oa]|molt lluminos[a]?|super luminos[oa]|very bright|sunny|soleado|assolellat|mucha luz|molta llum|luminos[oa]|lluminos[a]?)\b/),
    openViews: has(/\b(vistas despejadas|vistes despejades|vistes obertes|vistas abiertas|open views|unobstructed views|vistas panoramicas|panoramic views)\b/),
    seaViews: has(/\b(vistas al mar|vistes al mar|sea views?)\b/),
    interior: has(/\b(patio de manzana|pati d'illa|interior de manzana|interior d'illa|piso interior|pis interior|inner courtyard)\b/),
    exterior: has(/\b((?:piso|todo|muy|totalmente) exterior|pis exterior|totalment exterior|exterior-facing)\b/),
  };
}

// ---------- sun ----------
/** Solar altitude / azimuth (deg, azimuth clockwise from north) at local solar time `hour`. */
export function sunPosition(declinationDeg: number, hour: number, latDeg = BCN_LAT) {
  const r = Math.PI / 180;
  const phi = latDeg * r, d = declinationDeg * r, H = (hour - 12) * 15 * r;
  const sinAlt = Math.sin(phi) * Math.sin(d) + Math.cos(phi) * Math.cos(d) * Math.cos(H);
  const alt = Math.asin(sinAlt);
  const az = Math.atan2(Math.sin(H), Math.cos(H) * Math.sin(phi) - Math.tan(d) * Math.cos(phi)) / r + 180;
  return { altitude: alt / r, azimuth: (az + 360) % 360 };
}

export const SEASONS = { winter: -23.44, equinox: 0, summer: 23.44 } as const;

/** Hours of direct sun on a façade facing `bearing`, given the obstruction angle seen from the window. */
export function sunHours(bearing: number, obstructionDeg: number): Record<keyof typeof SEASONS, number> {
  const out = { winter: 0, equinox: 0, summer: 0 };
  for (const [season, dec] of Object.entries(SEASONS) as [keyof typeof SEASONS, number][])
    for (let h = 4; h <= 20; h += 0.25) {
      const s = sunPosition(dec, h);
      const off = Math.abs(((s.azimuth - bearing + 540) % 360) - 180);
      if (s.altitude > Math.max(0, obstructionDeg) && off < 85) out[season] += 0.25;
    }
  return out;
}

// ---------- elevation ----------
const WMS = "https://geoserveis.icgc.cat/servei/catalunya/elevacions-territorial/wms";
export const DSM_LAYER = "model-elevacions-terreny-edificis-catalunya-lidar-1m-2021-2023";
const MAX_FEATURES = 5000;

export interface HeightPoint { lat: number; lon: number; h: number }

export function elevationUrl(lat: number, lon: number, radiusM: number): string {
  // The server keeps pixels square in DEGREES, so ask for a degree-square window: 101 px spanning 100 m east–west.
  // RADIUS (pixels) is then ≈ metres east–west and ≈ 1.33× that north–south at this latitude.
  const h = 50 / (111_320 * Math.cos((lat * Math.PI) / 180));
  const b = { west: lon - h, east: lon + h, south: lat - h, north: lat + h };
  const p = new URLSearchParams({
    SERVICE: "WMS", VERSION: "1.3.0", REQUEST: "GetFeatureInfo", LAYERS: DSM_LAYER, QUERY_LAYERS: DSM_LAYER, STYLES: "", CRS: "CRS:84",
    BBOX: [b.west, b.south, b.east, b.north].map((x) => x.toFixed(7)).join(","), WIDTH: "101", HEIGHT: "101", I: "50", J: "50",
    INFO_FORMAT: "application/json", FEATURE_COUNT: String(MAX_FEATURES), RADIUS: String(Math.round(radiusM)),
  });
  return `${WMS}?${p}`;
}

export function parseElevation(body: string): HeightPoint[] {
  const d = JSON.parse(body) as { features?: { geometry?: { coordinates?: number[] }; properties?: Record<string, unknown> }[] };
  const out: HeightPoint[] = [];
  for (const f of d.features ?? []) {
    const [lon, lat] = f.geometry?.coordinates ?? [];
    const h = Number(f.properties?.["Elevació"]);
    if (Number.isFinite(lat) && Number.isFinite(lon) && Number.isFinite(h) && h > -20 && h < 1000) out.push({ lat, lon, h });
  }
  return out;
}

export interface SectorProfile {
  facadeAtM?: number; // distance from the centre to where the own building ends
  openGapM?: number; // free width beyond the façade before the next obstacle (≥ reach when nothing)
  obstacleHeightM?: number; // above ground
  obstructionDeg: number; // elevation angle from the window to the highest obstacle
  hwRatio?: number; // street-canyon height / width
  blocked: boolean; // party wall: no open space on this side
}

export interface ViewProfile {
  groundM: number; // terrain elevation, metres above sea level
  viewerM: number; // eye level, metres above sea level (groundM + viewerAboveGroundM)
  viewerAboveGroundM: number; // eye level above the street: 1.5 on the ground floor, else 4 + (floor - 1) × 3.1 + 1.5
  heightDatum: string;
  ownRoofM?: number; // measured above ground
  cadastreHeightM?: number; // floors × 3.1
  sectors: Partial<Record<Compass, SectorProfile>>;
}

export function viewerHeight(floor: string | undefined, topFloor?: number): number {
  const c = floorCode(floor);
  let n: number | undefined;
  if (c === "0") n = 0;
  else if (c === "EN") n = 0.6;
  else if (c === "PR") n = 1;
  else if (c === "AT" || c === "SA") n = topFloor ?? 6;
  else if (c && /^\d+$/.test(c)) n = Number(c);
  n ??= topFloor ? Math.max(1, Math.round(topFloor / 2)) : 3;
  return (n <= 0 ? 0 : GROUND_FLOOR_M + (n - 1) * FLOOR_HEIGHT_M) + 1.5;
}

/** Ray-march the height grid in each direction. Pure. `reachM` = how far the grid can be trusted per direction. */
export function analyseView(points: HeightPoint[], lat: number, lon: number, floor: string | undefined, directions: Compass[], topFloor?: number): ViewProfile | undefined {
  if (points.length < 50) return undefined;
  const mLon = 111_320 * Math.cos((lat * Math.PI) / 180);
  const grid = new Map<string, number>();
  for (const p of points) grid.set(`${Math.round((p.lon - lon) * mLon)},${Math.round((p.lat - lat) * 111_320)}`, p.h);
  const at = (x: number, y: number) => {
    const X = Math.round(x), Y = Math.round(y);
    for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [-1, 0], [0, -1]]) {
      const v = grid.get(`${X + dx},${Y + dy}`);
      if (v !== undefined) return v;
    }
    return undefined;
  };
  const sorted = points.map((p) => p.h).sort((a, b) => a - b);
  const ground = sorted[Math.floor(sorted.length * 0.05)];
  const viewer = viewerHeight(floor, topFloor);
  const own = [at(0, 0), at(3, 3), at(-3, -3), at(3, -3), at(-3, 3)].filter((x): x is number => x !== undefined);
  const out: ViewProfile = {
    groundM: +ground.toFixed(1), viewerM: +(+ground.toFixed(1) + viewer).toFixed(1), viewerAboveGroundM: +viewer.toFixed(1),
    heightDatum: "groundM and viewerM are metres above sea level; viewerAboveGroundM, ownRoofM, cadastreHeightM and obstacleHeightM are above ground.",
    ...(own.length ? { ownRoofM: +(Math.max(...own) - ground).toFixed(1) } : {}),
    ...(topFloor !== undefined ? { cadastreHeightM: +(GROUND_FLOOR_M + topFloor * FLOOR_HEIGHT_M).toFixed(1) } : {}),
    sectors: {},
  };
  for (const dir of directions) {
    const r = (BEARING[dir] * Math.PI) / 180;
    const sx = Math.sin(r), sy = Math.cos(r);
    let facade: number | undefined, gap: number | undefined, wallGap: number | undefined, obstacle = 0, angle = 0, reach = 0;
    // "open" = street level, or anything well below both the window and the own roof (low patio roofs are not walls)
    const open = Math.max(3, Math.min(viewer, (out.ownRoofM ?? 0) - 6));
    for (let d = 0; d <= 70; d++) {
      const h = at(sx * d, sy * d);
      if (h === undefined) { if (d > reach + 2) break; continue; }
      reach = d;
      const above = h - ground;
      if (facade === undefined) { if (above < open) facade = d; continue; }
      if (above >= open) wallGap ??= d - facade;
      if (above >= 3) {
        gap ??= d - facade;
        obstacle = Math.max(obstacle, above);
        angle = Math.max(angle, (Math.atan2(above - viewer, Math.max(1, d - facade)) * 180) / Math.PI);
      }
    }
    if (reach < 10) continue;
    // never left the building (or left it only through a lightwell) -> party wall / blind side
    const blocked = facade === undefined ? reach >= 20 : wallGap !== undefined && wallGap < 4;
    if (facade === undefined) out.sectors[dir] = { obstructionDeg: blocked ? 90 : 0, blocked };
    else {
      const open = gap ?? reach - facade;
      out.sectors[dir] = {
        facadeAtM: facade, openGapM: open, obstacleHeightM: +obstacle.toFixed(1), obstructionDeg: Math.round(angle), blocked,
        ...(obstacle && open ? { hwRatio: +(obstacle / open).toFixed(2) } : {}),
      };
    }
  }
  return out;
}

export interface CueVerdict { lr: number; reasons: string[] }

/** How plausible are the listing's orientation / light claims from this building at this floor? Pure heuristics. */
export function scoreView(cues: ViewCues, v: ViewProfile): CueVerdict {
  let lr = 1;
  const reasons: string[] = [];
  const open = (Object.entries(v.sectors) as [Compass, SectorProfile][]).filter(([, s]) => !s.blocked);
  const wanted: Compass[] = [...cues.orientations];
  if (cues.morningSun && !wanted.length) wanted.push("E");
  if (cues.afternoonSun && !wanted.length) wanted.push("W");
  for (const dir of wanted) {
    const s = v.sectors[dir];
    if (!s) continue;
    if (s.blocked) { lr *= 0.5; reasons.push(`no open façade to the ${dir} (party wall / neighbour within 4 m)`); }
    else {
      lr *= 1.3;
      // a lower roof right next door does not close the view: say "below the window", not "1 m gap"
      const detail = s.obstructionDeg === 0 && s.obstacleHeightM ? " (neighbours stay below the window)" : s.openGapM !== undefined ? ` (${s.openGapM} m before the next obstacle)` : "";
      reasons.push(`open ${dir} side${detail}`);
    }
  }
  const relevant = wanted.length ? wanted.map((d) => v.sectors[d]).filter((s): s is SectorProfile => !!s && !s.blocked) : open.map(([, s]) => s);
  if (relevant.length) {
    const best = Math.min(...relevant.map((s) => s.obstructionDeg));
    if (cues.bright) {
      if (best <= 25) { lr *= 1.4; reasons.push(`bright claim plausible: obstruction only ${best}° at this floor`); }
      else if (best >= 50) { lr *= 0.6; reasons.push(`"bright" doubtful: neighbours rise ${best}° above this floor`); }
    }
    if (cues.openViews || cues.seaViews) {
      if (best <= 8) { lr *= 1.8; reasons.push(`open views plausible: obstruction ${best}°`); }
      else if (best >= 30) { lr *= 0.45; reasons.push(`open views doubtful: obstruction ${best}°`); }
    }
  }
  return { lr: Math.round(Math.max(0.25, Math.min(3, lr)) * 100) / 100, reasons };
}

// A response holds ≈5.5 cells per RADIUS², so one request safely covers RADIUS ≤ 28 (≈28 m east–west, 37 m north–south).
// One claimed direction: one window shifted 20 m that way. Otherwise two windows, east and west of the building.
const viewWindows = (lat: number, lon: number, dirs: Compass[]) => {
  const mLon = 111_320 * Math.cos((lat * Math.PI) / 180);
  if (dirs.length !== 1) return [-18, 18].map((dx) => ({ lat, lon: lon + dx / mLon, radiusM: 28 }));
  const r = (BEARING[dirs[0]] * Math.PI) / 180;
  return [{ lat: lat + (20 * Math.cos(r)) / 111_320, lon: lon + (20 * Math.sin(r)) / mLon, radiusM: 26 }];
};

/** Height cells around a building: 1–2 subrequests. Throws on failure or a truncated answer. */
export async function fetchHeights(lat: number, lon: number, directions: Compass[], budget: Budget): Promise<HeightPoint[]> {
  // not cached: a window is ~1 MB; the derived profile is what gets cached
  const parts = await Promise.all(viewWindows(lat, lon, directions).map(async (w) => {
    const points = parseElevation(await getText(elevationUrl(w.lat, w.lon, w.radiusM), 20000, budget, { maxRetries: 0 }));
    // a capped answer is cut off row by row: part of the neighbourhood would silently look empty
    if (points.length >= MAX_FEATURES) throw new Error("ICGC height grid truncated");
    return points;
  }));
  return parts.flat();
}

export async function viewProfile(lat: number, lon: number, floor: string | undefined, directions: Compass[], budget: Budget, topFloor?: number): Promise<ViewProfile | undefined> {
  return cached(`view:${lat.toFixed(5)},${lon.toFixed(5)},${floor},${directions.join("")},${topFloor}`, async () =>
    analyseView(await fetchHeights(lat, lon, directions, budget), lat, lon, floor, directions, topFloor));
}

export const directionsFor = (cues: ViewCues): Compass[] => {
  const d = [...cues.orientations];
  if (!d.length && cues.morningSun) d.push("E");
  if (!d.length && cues.afternoonSun) d.push("W");
  return d.length ? d : (Object.keys(BEARING) as Compass[]);
};

export function solarSummary(cues: ViewCues, v?: ViewProfile) {
  return directionsFor(cues).filter((d) => !v?.sectors[d]?.blocked).map((d) => {
    const obstructionDeg = v?.sectors[d]?.obstructionDeg;
    return { facing: d, obstructionDeg, directSunHours: sunHours(BEARING[d], obstructionDeg ?? 0), assumesNoObstruction: obstructionDeg === undefined };
  });
}

// ---------- imagery ----------
const env = (k: string) => (typeof process !== "undefined" ? process.env?.[k] : undefined) || undefined;

export const mapillaryViewerUrl = (lat: number, lon: number) => `https://www.mapillary.com/app/?lat=${lat.toFixed(6)}&lng=${lon.toFixed(6)}&z=18`;
export const streetViewUrl = (lat: number, lon: number, heading?: number) =>
  `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${lat.toFixed(6)},${lon.toFixed(6)}${heading !== undefined ? `&heading=${Math.round(heading)}` : ""}`;

export function bearingDeg(lat1: number, lon1: number, lat2: number, lon2: number) {
  const x = (lon2 - lon1) * Math.cos((lat1 * Math.PI) / 180);
  return ((Math.atan2(x, lat2 - lat1) * 180) / Math.PI + 360) % 360;
}

export interface MapillaryImage { id: string; thumbUrl?: string; viewerUrl: string; capturedAt?: string; distanceM: number; compassDeg: number; offAxisDeg: number }
export interface Mapillary { available: boolean; reason?: string; viewerUrl: string; images?: MapillaryImage[] }

/** Images within ~60 m whose camera points at the parcel (±50°), nearest and most head-on first. */
export async function mapillaryFacing(lat: number, lon: number, budget: Budget): Promise<Mapillary> {
  const viewerUrl = mapillaryViewerUrl(lat, lon);
  const token = env("MAPILLARY_ACCESS_TOKEN");
  if (!token) return { available: false, reason: "MAPILLARY_ACCESS_TOKEN not configured", viewerUrl };
  const b = bboxAround(lat, lon, 60);
  const url = `https://graph.mapillary.com/images?${new URLSearchParams({
    fields: "id,computed_geometry,geometry,computed_compass_angle,compass_angle,captured_at,thumb_1024_url",
    bbox: [b.west, b.south, b.east, b.north].map((x) => x.toFixed(6)).join(","), limit: "100",
  })}`;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 10_000);
  try {
    budget.take();
    // token goes in a header so it never appears in a URL or log line
    const res = await fetch(url, { headers: { Authorization: `OAuth ${token}` }, signal: ctrl.signal });
    if (!res.ok) return { available: false, reason: `Mapillary HTTP ${res.status}`, viewerUrl };
    const data = ((await res.json()) as { data?: Record<string, any>[] }).data ?? [];
    const images: MapillaryImage[] = [];
    for (const i of data) {
      const [ilon, ilat] = (i.computed_geometry ?? i.geometry)?.coordinates ?? [];
      const compass = i.computed_compass_angle ?? i.compass_angle;
      if (!Number.isFinite(ilat) || !Number.isFinite(ilon) || !Number.isFinite(compass)) continue;
      const d = distanceM(ilat, ilon, lat, lon);
      const off = Math.abs(((bearingDeg(ilat, ilon, lat, lon) - compass + 540) % 360) - 180);
      if (d > 60 || off > 50) continue;
      images.push({
        id: String(i.id), thumbUrl: i.thumb_1024_url, viewerUrl: `https://www.mapillary.com/app/?pKey=${i.id}&focus=photo`,
        capturedAt: i.captured_at ? new Date(i.captured_at).toISOString().slice(0, 10) : undefined,
        distanceM: Math.round(d), compassDeg: Math.round(compass), offAxisDeg: Math.round(off),
      });
    }
    images.sort((a, c) => a.distanceM + a.offAxisDeg / 2 - (c.distanceM + c.offAxisDeg / 2));
    return { available: true, viewerUrl, images: images.slice(0, 3) };
  } catch (e) {
    return { available: false, reason: e instanceof BudgetExceededError ? "subrequest budget reached" : "Mapillary request failed", viewerUrl };
  } finally {
    clearTimeout(t);
  }
}

export interface StreetView { viewerUrl: string; metadata?: { status: string; panoDate?: string }; note?: string }

export async function streetView(lat: number, lon: number, budget?: Budget): Promise<StreetView> {
  const key = env("GOOGLE_MAPS_API_KEY");
  if (!key || !budget) return { viewerUrl: streetViewUrl(lat, lon) };
  try {
    const url = `https://maps.googleapis.com/maps/api/streetview/metadata?${new URLSearchParams({ location: `${lat},${lon}`, radius: "60", source: "outdoor", key })}`;
    const m = JSON.parse(await getText(url, 8000, budget, { maxRetries: 0 })) as { status: string; date?: string; location?: { lat: number; lng: number } };
    const heading = m.location ? bearingDeg(m.location.lat, m.location.lng, lat, lon) : undefined;
    return {
      viewerUrl: m.location ? streetViewUrl(m.location.lat, m.location.lng, heading) : streetViewUrl(lat, lon),
      metadata: { status: m.status, panoDate: m.date },
      note: "Static API images need your own key appended; this server never returns it.",
    };
  } catch {
    // never echo the request URL: it carries the key
    return { viewerUrl: streetViewUrl(lat, lon), metadata: { status: "unavailable" } };
  }
}

export interface Imagery { cadastreFacadePhoto?: string; streetView: StreetView; mapillary: Mapillary }

export const staticImagery = (lat: number, lon: number, parcelRef?: string): Imagery => ({
  ...(parcelRef ? { cadastreFacadePhoto: facadePhotoUrl(parcelRef) } : {}),
  streetView: { viewerUrl: streetViewUrl(lat, lon) },
  mapillary: env("MAPILLARY_ACCESS_TOKEN")
    ? { available: false, reason: "not queried for this candidate (top candidates only)", viewerUrl: mapillaryViewerUrl(lat, lon) }
    : { available: false, reason: "MAPILLARY_ACCESS_TOKEN not configured", viewerUrl: mapillaryViewerUrl(lat, lon) },
});

export const ICGC_ATTRIBUTION = "Heights: ICGC 1 m LiDAR terrain+buildings model 2021–2023 (CC BY 4.0). Heuristic: verify on a visit.";
export const MAX_VIEW_CANDIDATES = 3;
/** Worst-case elevation requests per candidate (two windows when no single direction is claimed). */
export const VIEW_REQUESTS = 2;

type Visual = CandidateBuilding & { imagery?: Imagery; view?: ViewProfile & { verdict: string[] } };

/** Attach imagery links to every candidate; query Mapillary / Street View metadata and ICGC heights for the top few (mutates). */
export async function applyVisual(cands: CandidateBuilding[], cues: ViewCues, floor: string | undefined, budget: Budget, warnings: string[], keepFree = 0) {
  const located = (cands as Visual[]).filter((b) => b.lat !== undefined && b.lon !== undefined);
  for (const b of located) b.imagery = staticImagery(b.lat!, b.lon!, b.parcelRef);
  const top = located.slice(0, MAX_VIEW_CANDIDATES);
  let examined = 0;
  if (hasViewCues(cues)) {
    const dirs = directionsFor(cues);
    for (const b of top) {
      if (budget.remaining - keepFree < (dirs.length === 1 ? 1 : VIEW_REQUESTS)) { warnings.push(`Subrequest budget (${budget.cap}) reached: elevation / view check incomplete.`); break; }
      const floors = (b.cadastre as { residentialFloors?: string[] } | undefined)?.residentialFloors;
      const nums = floors?.filter((f) => /^\d+$/.test(f)).map(Number);
      const topFloor = nums?.length ? Math.max(...nums) + (floors!.includes("AT") ? 1 : 0) : undefined;
      try {
        const v = await viewProfile(b.lat!, b.lon!, floor, dirs, budget, topFloor);
        if (!v) continue;
        examined++;
        const s = scoreView(cues, v);
        b.view = { ...v, verdict: s.reasons };
        if (s.lr !== 1) {
          const pts = Math.max(-6, Math.min(6, Math.round(Math.log(s.lr) * 7)));
          b.bestScore += pts;
          b.score = b.bestScore;
          b.reasons = [...new Set([...(b.reasons ?? []), ...s.reasons])];
          setExtraEvidence(b, ev("orientation / light / view vs ICGC heights", s.lr));
        }
      } catch (e) {
        if (!(e instanceof BudgetExceededError)) warnings.push("ICGC elevation service unavailable — orientation / view claims not scored.");
        break;
      }
    }
  }
  if (env("MAPILLARY_ACCESS_TOKEN")) for (const b of top) if (budget.remaining > keepFree) b.imagery!.mapillary = await mapillaryFacing(b.lat!, b.lon!, budget);
  if (env("GOOGLE_MAPS_API_KEY")) for (const b of top) if (budget.remaining > keepFree) b.imagery!.streetView = await streetView(b.lat!, b.lon!, budget);
  return { cues, candidatesElevationChecked: examined, ...(examined ? { attribution: ICGC_ATTRIBUTION } : {}) };
}
