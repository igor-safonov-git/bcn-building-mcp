// Portal map circles: every portal draws its own "approximate location" circle for the same flat. Circles that overlap all
// contain the flat, so their intersection is a smaller search area than any single one. Pure geometry, no I/O.
//
// Rules:
//  - two circles overlap when distanceM(a, b) <= a.radiusM + b.radiusM;
//  - the largest set of mutually-overlapping circles (a clique) is the active cluster; the others are outliers;
//  - with >= 2 active circles the area is their intersection, which always lies inside the smallest of them: that one is the
//    fetch region, and every point is then tested against ALL active circles;
//  - when no two circles overlap, the smallest circle alone is used ("no_overlap");
//  - when the intersection holds no candidate at all, the caller falls back to the smallest circle ("empty_intersection").
import { distanceM } from "./geo.js";

export interface PortalCircle {
  lat: number;
  lon: number;
  radiusM: number;
  portal?: string;
}

/** What a caller may give: `lng` is accepted for `lon`, and the radius may be left out. */
export interface PortalCircleInput {
  lat: number;
  lon?: number;
  lng?: number;
  radiusM?: number;
  portal?: string;
}

export type CircleStrategy = "single" | "intersection" | "smallest_circle_fallback";
export type CircleFallbackReason = "no_overlap" | "empty_intersection";
export type DroppedReason = "outlier" | "no_overlap" | "empty_intersection_fallback";
export type DroppedCircle = PortalCircle & { reason: DroppedReason };

export interface CircleTightening {
  strategy: CircleStrategy;
  fallbackReason?: CircleFallbackReason;
  effectiveCenter: { lat: number; lon: number };
  effectiveRadiusM: number;
  inputCircles: PortalCircle[];
  activeCircles: PortalCircle[];
  droppedCircles: DroppedCircle[];
  parcelsBeforeIntersection?: number;
  parcelsAfterIntersection?: number;
}

export const MIN_CIRCLE_RADIUS_M = 10;
export const MAX_CIRCLE_RADIUS_M = 500;
/** The cluster search tries every subset: bounded so it stays instant. */
export const MAX_PORTAL_CIRCLES = 12;
/** Two circles with centres this close and the same radius are the same circle. */
export const SAME_CIRCLE_M = 1;

/** One circle in canonical form (`lng` -> `lon`, radius defaulted and clamped). Undefined when the coordinates are unusable. Pure. */
export function normaliseCircle(c: PortalCircleInput, defaultRadiusM: number): PortalCircle | undefined {
  const lon = c.lon ?? c.lng;
  if (!Number.isFinite(c.lat) || lon === undefined || !Number.isFinite(lon) || Math.abs(c.lat) > 90 || Math.abs(lon) > 180) return undefined;
  const r = c.radiusM !== undefined && Number.isFinite(c.radiusM) && c.radiusM > 0 ? c.radiusM : defaultRadiusM;
  const portal = c.portal?.trim();
  return { lat: c.lat, lon, radiusM: Math.min(MAX_CIRCLE_RADIUS_M, Math.max(MIN_CIRCLE_RADIUS_M, r)), ...(portal ? { portal } : {}) };
}

export const sameCircle = (a: PortalCircle, b: PortalCircle) =>
  a.radiusM === b.radiusM && distanceM(a.lat, a.lon, b.lat, b.lon) <= SAME_CIRCLE_M;

/** Drop circles identical (within a metre, same radius) to an earlier one. The first occurrence (and its portal name) stays. Pure. */
export function dedupeCircles(list: PortalCircle[]): PortalCircle[] {
  const out: PortalCircle[] = [];
  for (const c of list) if (!out.some((o) => sameCircle(o, c))) out.push(c);
  return out;
}

/** Normalise, drop unusable and duplicate circles, cap the count. `rejected` counts the unusable ones. Pure. */
export function normaliseCircles(list: PortalCircleInput[] | undefined, defaultRadiusM: number): { circles: PortalCircle[]; rejected: number; truncated: number } {
  const ok = (list ?? []).map((c) => normaliseCircle(c, defaultRadiusM));
  const good = dedupeCircles(ok.filter((c): c is PortalCircle => !!c));
  return { circles: good.slice(0, MAX_PORTAL_CIRCLES), rejected: ok.length - ok.filter(Boolean).length, truncated: Math.max(0, good.length - MAX_PORTAL_CIRCLES) };
}

export const circlesOverlap = (a: PortalCircle, b: PortalCircle) => distanceM(a.lat, a.lon, b.lat, b.lon) <= a.radiusM + b.radiusM;

/**
 * Indices of the largest set of circles that all overlap each other. Ties: the smaller min(radiusM), then the smaller
 * max(radiusM), then the earlier circles. Pure.
 */
export function largestOverlapCluster(circles: PortalCircle[]): number[] {
  const n = Math.min(circles.length, MAX_PORTAL_CIRCLES);
  if (n === 0) return [];
  const adj = circles.slice(0, n).map((a, i) => circles.slice(0, n).reduce((m, b, j) => (i !== j && circlesOverlap(a, b) ? m | (1 << j) : m), 0));
  let best: { mask: number; size: number; min: number; max: number } | undefined;
  for (let mask = 1; mask < 1 << n; mask++) {
    const members = [...Array(n).keys()].filter((i) => mask & (1 << i));
    if (!members.every((i) => ((adj[i] | (1 << i)) & mask) === mask)) continue;
    const radii = members.map((i) => circles[i].radiusM);
    const cand = { mask, size: members.length, min: Math.min(...radii), max: Math.max(...radii) };
    if (!best || cand.size > best.size || (cand.size === best.size && (cand.min < best.min || (cand.min === best.min && cand.max < best.max)))) best = cand;
  }
  return [...Array(n).keys()].filter((i) => best!.mask & (1 << i));
}

/** The smallest circle (first one on a tie). Pure. */
export function smallestCircle<T extends PortalCircle>(circles: T[]): T {
  return circles.reduce((a, b) => (b.radiusM < a.radiusM ? b : a));
}

export interface CircleSelection {
  strategy: CircleStrategy;
  fallbackReason?: CircleFallbackReason;
  active: PortalCircle[];
  dropped: DroppedCircle[];
}

/** Which circles apply: the largest overlapping cluster, or the smallest circle when none overlap. Needs >= 1 circle. Pure. */
export function selectCircles(circles: PortalCircle[]): CircleSelection {
  if (circles.length === 1) return { strategy: "single", active: [circles[0]], dropped: [] };
  const cluster = largestOverlapCluster(circles);
  if (cluster.length >= 2)
    return {
      strategy: "intersection",
      active: cluster.map((i) => circles[i]),
      dropped: circles.flatMap((c, i) => (cluster.includes(i) ? [] : [{ ...c, reason: "outlier" as const }])),
    };
  const keep = smallestCircle(circles);
  return {
    strategy: "smallest_circle_fallback",
    fallbackReason: "no_overlap",
    active: [keep],
    dropped: circles.filter((c) => c !== keep).map((c) => ({ ...c, reason: "no_overlap" as const })),
  };
}

/** Is the point inside every circle? Pure. */
export const insideAllCircles = (lat: number, lon: number, circles: PortalCircle[]) =>
  circles.every((c) => distanceM(lat, lon, c.lat, c.lon) <= c.radiusM);

/** The transparent metadata for a selection. The fetch region is the smallest active circle (the intersection lies inside it). Pure. */
export function tighteningOf(input: PortalCircle[], sel: CircleSelection): CircleTightening {
  const eff = smallestCircle(sel.active);
  return {
    strategy: sel.strategy,
    ...(sel.fallbackReason ? { fallbackReason: sel.fallbackReason } : {}),
    effectiveCenter: { lat: eff.lat, lon: eff.lon },
    effectiveRadiusM: eff.radiusM,
    inputCircles: input,
    activeCircles: sel.active,
    droppedCircles: sel.dropped,
  };
}

/** The intersection held no candidate: keep only the smallest active circle. Pure. */
export function fallBackToSmallest(t: CircleTightening, counts: { before: number; after: number }): CircleTightening {
  const keep = smallestCircle(t.activeCircles);
  return {
    ...t,
    strategy: "smallest_circle_fallback",
    fallbackReason: "empty_intersection",
    effectiveCenter: { lat: keep.lat, lon: keep.lon },
    effectiveRadiusM: keep.radiusM,
    activeCircles: [keep],
    droppedCircles: [...t.droppedCircles, ...t.activeCircles.filter((c) => c !== keep).map((c) => ({ ...c, reason: "empty_intersection_fallback" as const }))],
    parcelsBeforeIntersection: counts.before,
    parcelsAfterIntersection: counts.after,
  };
}

/**
 * All circles of one search, in canonical form: the caller's circles, the top-level pin (when given; a duplicate of a named circle is dropped), the circles of confident
 * duplicates. Identical circles are merged. Pure.
 */
export function collectCircles(parts: { pin?: { lat: number; lon: number; radiusM: number }; circles?: PortalCircleInput[]; duplicates?: PortalCircle[]; defaultRadiusM: number }): { circles: PortalCircle[]; warnings: string[] } {
  const given = normaliseCircles(parts.circles, parts.defaultRadiusM);
  const warnings: string[] = [];
  if (given.rejected) warnings.push(`${given.rejected} portal circle(s) ignored: lat and lon (or lng) are required.`);
  const all = dedupeCircles([...given.circles, ...(parts.pin ? [{ lat: parts.pin.lat, lon: parts.pin.lon, radiusM: parts.pin.radiusM }] : []), ...(parts.duplicates ?? [])]);
  if (all.length > MAX_PORTAL_CIRCLES) warnings.push(`Only the first ${MAX_PORTAL_CIRCLES} of ${all.length} portal circles were used.`);
  return { circles: all.slice(0, MAX_PORTAL_CIRCLES), warnings };
}

/** One line for a warning. */
export const describeCircle = (c: PortalCircle) => `${c.portal ? `${c.portal} ` : ""}${c.lat.toFixed(5)},${c.lon.toFixed(5)} r=${c.radiusM} m`;
