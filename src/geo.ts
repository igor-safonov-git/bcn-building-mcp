// Minimal geometry helpers: WGS84 -> UTM (ETRS89 ≈ WGS84 at metre level), point-in-polygon.

/** Forward transverse Mercator, WGS84 ellipsoid. Returns [easting, northing] in metres. */
export function toUtm(lat: number, lon: number, zone = 31): [number, number] {
  const a = 6378137;
  const f = 1 / 298.257223563;
  const k0 = 0.9996;
  const e2 = f * (2 - f);
  const ep2 = e2 / (1 - e2);
  const rad = Math.PI / 180;
  const phi = lat * rad;
  const lam = lon * rad;
  const lam0 = ((zone - 1) * 6 - 180 + 3) * rad;
  const N = a / Math.sqrt(1 - e2 * Math.sin(phi) ** 2);
  const T = Math.tan(phi) ** 2;
  const C = ep2 * Math.cos(phi) ** 2;
  const A = Math.cos(phi) * (lam - lam0);
  const M =
    a *
    ((1 - e2 / 4 - (3 * e2 ** 2) / 64 - (5 * e2 ** 3) / 256) * phi -
      ((3 * e2) / 8 + (3 * e2 ** 2) / 32 + (45 * e2 ** 3) / 1024) * Math.sin(2 * phi) +
      ((15 * e2 ** 2) / 256 + (45 * e2 ** 3) / 1024) * Math.sin(4 * phi) -
      ((35 * e2 ** 3) / 3072) * Math.sin(6 * phi));
  const x =
    k0 * N * (A + ((1 - T + C) * A ** 3) / 6 + ((5 - 18 * T + T ** 2 + 72 * C - 58 * ep2) * A ** 5) / 120) + 500000;
  const y =
    k0 *
    (M +
      N *
        Math.tan(phi) *
        (A ** 2 / 2 + ((5 - T + 9 * C + 4 * C ** 2) * A ** 4) / 24 + ((61 - 58 * T + T ** 2 + 600 * C - 330 * ep2) * A ** 6) / 720));
  return [x, y];
}

/** Inverse transverse Mercator (UTM zone 31N, WGS84/ETRS89): [easting, northing] -> [lat, lon] in degrees. Used for Cadastre ATOM files (EPSG:25831). */
export function fromUtm(x: number, y: number, zone = 31): [number, number] {
  const a = 6378137;
  const f = 1 / 298.257223563;
  const k0 = 0.9996;
  const e2 = f * (2 - f);
  const ep2 = e2 / (1 - e2);
  const e1 = (1 - Math.sqrt(1 - e2)) / (1 + Math.sqrt(1 - e2));
  const M = y / k0;
  const mu = M / (a * (1 - e2 / 4 - (3 * e2 ** 2) / 64 - (5 * e2 ** 3) / 256));
  const phi1 =
    mu +
    ((3 * e1) / 2 - (27 * e1 ** 3) / 32) * Math.sin(2 * mu) +
    ((21 * e1 ** 2) / 16 - (55 * e1 ** 4) / 32) * Math.sin(4 * mu) +
    ((151 * e1 ** 3) / 96) * Math.sin(6 * mu) +
    ((1097 * e1 ** 4) / 512) * Math.sin(8 * mu);
  const N1 = a / Math.sqrt(1 - e2 * Math.sin(phi1) ** 2);
  const T1 = Math.tan(phi1) ** 2;
  const C1 = ep2 * Math.cos(phi1) ** 2;
  const R1 = (a * (1 - e2)) / (1 - e2 * Math.sin(phi1) ** 2) ** 1.5;
  const D = (x - 500000) / (N1 * k0);
  const lat =
    phi1 -
    ((N1 * Math.tan(phi1)) / R1) *
      (D ** 2 / 2 - ((5 + 3 * T1 + 10 * C1 - 4 * C1 ** 2 - 9 * ep2) * D ** 4) / 24 + ((61 + 90 * T1 + 298 * C1 + 45 * T1 ** 2 - 252 * ep2 - 3 * C1 ** 2) * D ** 6) / 720);
  const lam0 = ((zone - 1) * 6 - 180 + 3) * (Math.PI / 180);
  const lon = lam0 + (D - ((1 + 2 * T1 + C1) * D ** 3) / 6 + ((5 - 2 * C1 + 28 * T1 - 3 * C1 ** 2 + 8 * ep2 + 24 * T1 ** 2) * D ** 5) / 120) / Math.cos(phi1);
  return [(lat * 180) / Math.PI, (lon * 180) / Math.PI];
}

export type Ring = [number, number][];

export function pointInRing([x, y]: [number, number], ring: Ring): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function distToSegment([px, py]: [number, number], [ax, ay]: [number, number], [bx, by]: [number, number]) {
  const dx = bx - ax;
  const dy = by - ay;
  const t = dx || dy ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy))) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/** Distance from point to polygon (0 if inside). Rings: first = outer, rest = holes (holes ignored for distance). */
export function distToPolygon(p: [number, number], rings: Ring[]): number {
  if (rings[0] && pointInRing(p, rings[0]) && !rings.slice(1).some((h) => pointInRing(p, h))) return 0;
  let d = Infinity;
  for (const r of rings) for (let i = 1; i < r.length; i++) d = Math.min(d, distToSegment(p, r[i - 1], r[i]));
  return d;
}

// ---------- WGS84 distance / bounding boxes ----------
const M_PER_DEG_LAT = 111_320;

/** Equirectangular distance in metres (accurate to <0.1 % at city scale). */
export function distanceM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const x = (lon2 - lon1) * M_PER_DEG_LAT * Math.cos(((lat1 + lat2) / 2) * (Math.PI / 180));
  const y = (lat2 - lat1) * M_PER_DEG_LAT;
  return Math.hypot(x, y);
}

export interface BBox { south: number; west: number; north: number; east: number }

/** Square bounding box of half-side `radiusM` around a point. */
export function bboxAround(lat: number, lon: number, radiusM: number): BBox {
  const dLat = radiusM / M_PER_DEG_LAT;
  const dLon = radiusM / (M_PER_DEG_LAT * Math.max(0.1, Math.cos((lat * Math.PI) / 180)));
  return { south: lat - dLat, west: lon - dLon, north: lat + dLat, east: lon + dLon };
}

/** Distance from a point to a lat/lon rectangle in metres (0 if inside). */
export function distToBBox(lat: number, lon: number, b: BBox): number {
  const clampLat = Math.min(Math.max(lat, b.south), b.north);
  const clampLon = Math.min(Math.max(lon, b.west), b.east);
  return distanceM(lat, lon, clampLat, clampLon);
}

/** Split a box into an n×n grid, dropping tiles that cannot touch the circle (centre, radius). */
export function tileBBox(b: BBox, n: number, centre?: { lat: number; lon: number; radiusM: number }): BBox[] {
  const out: BBox[] = [];
  for (let i = 0; i < n; i++)
    for (let j = 0; j < n; j++) {
      const t: BBox = {
        south: b.south + ((b.north - b.south) * i) / n,
        north: b.south + ((b.north - b.south) * (i + 1)) / n,
        west: b.west + ((b.east - b.west) * j) / n,
        east: b.west + ((b.east - b.west) * (j + 1)) / n,
      };
      if (!centre || distToBBox(centre.lat, centre.lon, t) <= centre.radiusM) out.push(t);
    }
  return out;
}
