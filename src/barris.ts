// Barcelona's 73 barris (public-data/barris.json.gz, built by scripts/build-barris.mjs from Open Data BCN, CC BY 4.0).
// A portal states the listing's barri; a building clearly outside it is unlikely to be the one. No I/O here.
import { distanceM } from "./geo.js";

export interface Barri { name: string; rings: [number, number][][] } // [lon, lat]
let barris: Barri[] = [];
export function setBarriData(data: unknown) {
  const list = (data as { barris?: Barri[] } | undefined)?.barris;
  barris = Array.isArray(list) ? list : [];
}
export const barrisLoaded = () => barris.length > 0;

/** Portal spellings that differ from the official name. */
const ALIASES: Record<string, string> = {
  "putget farro": "putxet farro",
  "sant andreu palomar": "sant andreu",
  "poble sec parc montjuic": "poble sec",
  "verdum": "verdun",
};
const FILLER = new Set(["el", "la", "les", "els", "l", "i", "d", "de", "del", "en", "barri", "barrio"]);
const key = (s: string) => {
  const k = s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\bsta\b/g, "santa").split(/[^a-z0-9]+/).filter((w) => w && !FILLER.has(w)).join(" ");
  return ALIASES[k] ?? k;
};

/** The barri a portal's neighbourhood name means; undefined when it is none of the 73. */
export function findBarri(name: string | undefined): Barri | undefined {
  if (!name) return undefined;
  const want = key(name);
  return barris.find((b) => key(b.name) === want);
}

/** 0 inside the barri, else metres to its nearest edge. Pure. */
export function metresOutside(b: Barri, lat: number, lon: number): number {
  let inside = false;
  let best = Infinity;
  const kx = Math.cos((lat * Math.PI) / 180);
  for (const ring of b.rings)
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i], [xj, yj] = ring[j];
      if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
      const dx = (xj - xi) * kx, dy = yj - yi;
      const t = dx || dy ? Math.max(0, Math.min(1, ((lon - xi) * kx * dx + (lat - yi) * dy) / (dx * dx + dy * dy))) : 0;
      best = Math.min(best, distanceM(lat, lon, yi + t * (yj - yi), xi + t * (xj - xi)));
    }
  return inside ? 0 : Math.round(best);
}

/** Slack for the simplified outlines, so that the border between two barris leaves no gap. */
const EDGE_M = 10;
/** Is the whole circle inside the city (the union of the barris)? Checked at the centre and 16 points of the rim. */
export function insideBarcelona(lat: number, lon: number, radiusM: number): boolean {
  const inCity = (y: number, x: number) => barris.some((b) => metresOutside(b, y, x) <= EDGE_M);
  const dLat = radiusM / 111_320;
  const dLon = dLat / Math.cos((lat * Math.PI) / 180);
  return inCity(lat, lon) && Array.from({ length: 16 }, (_, i) => (i * Math.PI) / 8).every((a) => inCity(lat + dLat * Math.sin(a), lon + dLon * Math.cos(a)));
}
