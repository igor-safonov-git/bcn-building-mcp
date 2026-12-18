// Static index of every Barcelona building (public-data/parcels-summary.json.gz, built by scripts/build-parcels-summary.mjs
// from the Catastro INSPIRE Buildings download, CC BY 4.0): what the live WFS would answer for a bbox, plus floor counts. No I/O.
import type { ParcelFeature } from "./cadastre.js";
import type { BBox } from "./geo.js";

/** [ref14, latE6, lonE6, dLatE6 (half height), dLonE6 (half width), year, floorsAboveGround, dwellings, grossAreaM2, useIdx]; 0 / -1 = unknown. */
export type ParcelRow = [string, number, number, number, number, number, number, number, number, number];
export interface ParcelsSummary { v: 1; bounds: BBox; uses: string[]; p: ParcelRow[] } // p sorted by latE6

/** Covers the half-height of a building whose centre lies just outside the box. */
const MARGIN_E6 = 2000;
let data: ParcelsSummary | undefined;

export function setParcelsSummaryData(d: unknown) {
  const s = d as Partial<ParcelsSummary> | undefined;
  data = s?.v === 1 && s.bounds && Array.isArray(s.uses) && Array.isArray(s.p) && s.p.length ? (s as ParcelsSummary) : undefined;
}
export const parcelsSummaryLoaded = () => data !== undefined;

/**
 * Buildings whose envelope intersects the box; undefined when nothing is loaded or the box is not inside the indexed rectangle.
 * The rectangle also holds parts of neighbouring towns, which are not indexed: the caller has to rule those out.
 */
export function queryParcelsSummary(bbox: BBox): ParcelFeature[] | undefined {
  if (!data) return undefined;
  const { bounds: b, uses, p } = data;
  if (bbox.south < b.south || bbox.north > b.north || bbox.west < b.west || bbox.east > b.east) return undefined;
  const from = bbox.south * 1e6 - MARGIN_E6;
  const to = bbox.north * 1e6 + MARGIN_E6;
  let lo = 0;
  let hi = p.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (p[mid][1] < from) lo = mid + 1;
    else hi = mid;
  }
  const out: ParcelFeature[] = [];
  for (let i = lo; i < p.length && p[i][1] <= to; i++) {
    const [parcelRef, lat, lon, dLat, dLon, year, floors, dwellings, area, use] = p[i];
    const envelope = { south: (lat - dLat) / 1e6, west: (lon - dLon) / 1e6, north: (lat + dLat) / 1e6, east: (lon + dLon) / 1e6 };
    if (envelope.south > bbox.north || envelope.north < bbox.south || envelope.west > bbox.east || envelope.east < bbox.west) continue;
    // fresh objects on every query: the search writes distanceM into them
    out.push({
      parcelRef,
      year: year || undefined,
      dwellings: dwellings || undefined,
      grossAreaM2: area || undefined,
      use: uses[use],
      envelope,
      lat: lat / 1e6,
      lon: lon / 1e6,
      floorsAboveGround: floors || undefined,
    });
  }
  return out;
}
