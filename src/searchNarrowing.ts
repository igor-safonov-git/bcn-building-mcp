// Shrinks the set of parcels worth a unit-list request using places the listing names: metro / landmark / amenity
// anchors (and explicit poi_constraints), plus streets, located from the ICAEN certificates already loaded for the
// circle. The intersection of every anchor's radius with the pin circle is inspected first; when it holds no parcel
// the caller falls back to the whole circle. Parcels outside it are not discarded — exclude_refs sweeps reach them, and when the
// listing names a street, its frontage parcels and any unused unit-list slots go to them at once.
import type { Budget } from "./http.js";
import { distanceM } from "./geo.js";
import { deaccent, streetTokens, ListingFacts } from "./findListing.js";
import { extractPlaces, extractStreets, resolvePlaces, shadowedByAmenity, coreName, inBarcelona, NETWORK_FACTOR, NamedPlace } from "./spatialLikelihood.js";
import { parsePoiText, resolvePoi, WALK_M_PER_MIN } from "./poi.js";
import type { EnergyCert } from "./icaen.js";

/** Slack on every radius: pins of stations / parcels are not exact. */
export const ANCHOR_BUFFER_M = 50;
/** "near / mentioned" street: parcels within this straight-line distance of one of its certificates. */
export const STREET_ANCHOR_M = 150;
export const NEXT_STREET_M = 100;
export const NARROW_MAX_NOMINATIM = 2;

export interface NarrowAnchor {
  name: string;
  type: string;
  radiusM: number; // straight line
  source: string;
  points: { lat: number; lon: number }[];
}

/** Straight-line radius of a named place: claimed minutes × 80 m, else its walking limit shortened to a straight line. */
const placeRadius = (p: NamedPlace) => Math.round((p.minutes ? p.minutes * WALK_M_PER_MIN : p.maxWalkM / NETWORK_FACTOR) + ANCHOR_BUFFER_M);

/** Resolve the listing's anchors. `online` allows up to NARROW_MAX_NOMINATIM geocoder requests; everything else is free. */
export async function resolveAnchors(f: ListingFacts, certs: EnergyCert[], pin: { lat: number; lon: number }, budget: Budget, opts: { online: boolean; keepFree: number }) {
  const anchors: NarrowAnchor[] = [];
  const unresolved: string[] = [];
  const seen = new Set<string>();

  const streets = extractStreets(f.description);
  for (const s of streets) {
    const tokens = streetTokens(s.name);
    const points = certs
      .filter((c) => c.lat !== undefined && c.lon !== undefined && tokens.length)
      .filter((c) => {
        const words = new Set(deaccent(c.address ?? "").toUpperCase().split(/[^A-Z0-9]+/));
        return tokens.every((t) => words.has(t));
      })
      .map((c) => ({ lat: c.lat!, lon: c.lon! }));
    if (!points.length) { unresolved.push(s.name); continue; }
    const radiusM = s.minutes ? s.minutes * WALK_M_PER_MIN + ANCHOR_BUFFER_M : s.cue === "next" ? NEXT_STREET_M : STREET_ANCHOR_M;
    anchors.push({ name: s.name, type: "street", radiusM, source: "icaen", points });
    seen.add(coreName(s.name));
  }

  const inStreet = (name: string) => streets.some((s) => coreName(s.name).includes(coreName(name)));
  // explicit constraints first: they win over the same place parsed from the text
  for (const c of f.poiConstraints ?? []) {
    const points = resolvePoi(c.name).map(({ lat, lon }) => ({ lat, lon }));
    if (!points.length) continue; // may still be found through the text below
    seen.add(coreName(c.name));
    anchors.push({ name: c.name, type: "poi", radiusM: Math.round((c.minutes ? c.minutes * WALK_M_PER_MIN : c.maxDistanceM) + ANCHOR_BUFFER_M), source: "transit", points });
  }

  // bus lines and supermarket chains have stops / branches everywhere: they cannot narrow anything
  const places = extractPlaces(f.description).filter((p) => p.type !== "bus" && p.type !== "supermarket" && !seen.has(coreName(p.name)));
  if (places.length && inBarcelona(pin.lat, pin.lon)) {
    const r = await resolvePlaces(places, budget, { keepFree: opts.online ? opts.keepFree : Infinity, maxNominatim: NARROW_MAX_NOMINATIM, overpass: false });
    for (const a of r.anchors) {
      seen.add(coreName(a.name));
      anchors.push({ name: a.name, type: a.type, radiusM: placeRadius(a), source: a.source, points: a.points });
    }
    unresolved.push(...r.unresolved.map((p) => p.name));
  }

  // "2 min from Verdaguer" has no transit word: the walking-time parser finds it (transit data only)
  const allPlaces = extractPlaces(f.description);
  for (const c of parsePoiText(f.description)) {
    if (seen.has(coreName(c.name)) || inStreet(c.name) || shadowedByAmenity(c, allPlaces)) continue;
    const points = resolvePoi(c.name).map(({ lat, lon }) => ({ lat, lon }));
    if (!points.length) continue;
    seen.add(coreName(c.name));
    anchors.push({ name: c.name, type: "poi", radiusM: Math.round((c.minutes ? c.minutes * WALK_M_PER_MIN : c.maxDistanceM) + ANCHOR_BUFFER_M), source: "transit", points });
  }
  return { anchors, unresolved };
}

/** Is the position inside every anchor's radius? Pure. */
export const withinAnchors = (anchors: NarrowAnchor[], lat: number | undefined, lon: number | undefined) =>
  lat !== undefined && lon !== undefined && anchors.every((a) => a.points.some((p) => distanceM(lat, lon, p.lat, p.lon) <= a.radiusM));
