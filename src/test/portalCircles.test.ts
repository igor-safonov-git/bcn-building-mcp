// Cross-portal map circles (intersection, outliers, smallest-circle fallback) and complementary clue merging. Network stubbed.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  normaliseCircle, normaliseCircles, circlesOverlap, largestOverlapCluster, selectCircles, insideAllCircles, collectCircles, tighteningOf,
  fallBackToSmallest, dedupeCircles, type PortalCircle, type CircleTightening,
} from "../portalCircles.js";
import { mergeCrossPortalClues, matchCrossPortal, scoreMatch, type PortalListing, type ListingMatch } from "../crossPortal.js";
import { findListing, type ListingFacts } from "../findListing.js";
import { sweepListing, type PassRunner } from "../identify.js";
import { compactResult } from "../compact.js";
import { buildServer, findAssetNeed, toFacts } from "../mcp.js";
import { applyMergedClues } from "../postProcess.js";
import { distanceM } from "../geo.js";
import { install, restoreFetch, feature, gml, icaenRow } from "./fixtures.js";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; restoreFetch(); });

/** A point `east` / `north` metres from `p`. */
const at = (p: { lat: number; lon: number }, east: number, north = 0) => ({
  lat: p.lat + north / 111_320,
  lon: p.lon + east / (111_320 * Math.cos(((p.lat + north / 222_640) * Math.PI) / 180)),
});
const circle = (p: { lat: number; lon: number }, east: number, radiusM: number, portal?: string): PortalCircle => ({ ...at(p, east), radiusM, ...(portal ? { portal } : {}) });

// ---------- pure geometry ----------
test("normaliseCircle: lng is read as lon, the radius is defaulted and clamped, unusable circles are rejected", () => {
  assert.deepEqual(normaliseCircle({ lat: 41.4, lng: 2.1, radiusM: 120, portal: " idealista " }, 150), { lat: 41.4, lon: 2.1, radiusM: 120, portal: "idealista" });
  assert.deepEqual(normaliseCircle({ lat: 41.4, lon: 2.1 }, 150), { lat: 41.4, lon: 2.1, radiusM: 150 });
  assert.equal(normaliseCircle({ lat: 41.4, lon: 2.1, lng: 9, radiusM: 5 }, 150)!.lon, 2.1, "lon wins over lng");
  assert.equal(normaliseCircle({ lat: 41.4, lon: 2.1, radiusM: 5 }, 150)!.radiusM, 10);
  assert.equal(normaliseCircle({ lat: 41.4, lon: 2.1, radiusM: 9000 }, 150)!.radiusM, 500);
  assert.equal(normaliseCircle({ lat: 41.4 }, 150), undefined);
  assert.equal(normaliseCircle({ lat: NaN, lon: 2 }, 150), undefined);
  const many = normaliseCircles([{ lat: 41.4, lng: 2.1 }, { lat: 41.4, lon: 2.1 }, { lat: 41.5 }], 150);
  assert.equal(many.circles.length, 1, "identical circles are merged");
  assert.equal(many.rejected, 1);
});

const P = { lat: 41.4, lon: 2.1 };

test("overlap rule is <=, and the largest mutually-overlapping cluster wins (outlier dropped)", () => {
  const a = circle(P, 0, 100), touching = circle(P, 200, 100), far = circle(P, 2000, 100);
  assert.ok(circlesOverlap(a, { ...touching, lon: at(P, 199.9).lon }));
  assert.equal(circlesOverlap(a, far), false);
  const b = circle(P, 120, 100);
  const sel = selectCircles([a, far, b]);
  assert.equal(sel.strategy, "intersection");
  assert.deepEqual(sel.active, [a, b]);
  assert.deepEqual(sel.dropped, [{ ...far, reason: "outlier" }]);
  assert.equal(sel.fallbackReason, undefined);
});

test("a clique needs EVERY pair to overlap: a chain A-B-C keeps the best pair only", () => {
  const a = circle(P, 0, 100), b = circle(P, 180, 100), c = circle(P, 360, 100);
  assert.ok(circlesOverlap(a, b) && circlesOverlap(b, c) && !circlesOverlap(a, c));
  const sel = selectCircles([a, b, c]);
  assert.equal(sel.active.length, 2);
  assert.equal(sel.dropped.length, 1);
});

test("cluster ties: smaller min radius, then smaller max radius, then earlier", () => {
  const big1 = circle(P, 0, 300), big2 = circle(P, 50, 300); // pair 1
  const small1 = circle(P, 5000, 80), small2 = circle(P, 5050, 200); // pair 2: smaller min radius
  assert.deepEqual(largestOverlapCluster([big1, big2, small1, small2]), [2, 3]);
  const x1 = circle(P, 0, 100), x2 = circle(P, 50, 150); // max 150
  const y1 = circle(P, 5000, 100), y2 = circle(P, 5050, 120); // max 120 -> wins
  assert.deepEqual(largestOverlapCluster([x1, x2, y1, y2]), [2, 3]);
});

test("no overlap: the smallest circle alone, the others reported as no_overlap; one circle: single", () => {
  const a = circle(P, 0, 150, "idealista"), b = circle(P, 3000, 90, "fotocasa"), c = circle(P, 6000, 200);
  const sel = selectCircles([a, b, c]);
  assert.equal(sel.strategy, "smallest_circle_fallback");
  assert.equal(sel.fallbackReason, "no_overlap");
  assert.deepEqual(sel.active, [b]);
  assert.deepEqual(sel.dropped.map((d) => [d.portal, d.reason]), [["idealista", "no_overlap"], [undefined, "no_overlap"]]);
  assert.equal(selectCircles([a]).strategy, "single");
  const t = tighteningOf([a, b, c], sel);
  assert.deepEqual(t.effectiveCenter, { lat: b.lat, lon: b.lon });
  assert.equal(t.effectiveRadiusM, 90);
  assert.deepEqual(t.inputCircles, [a, b, c]);
});

test("insideAllCircles, fallBackToSmallest and collectCircles (pin dedupe within ~1 m and same radius)", () => {
  const a = circle(P, 0, 100), b = circle(P, 150, 100);
  assert.equal(insideAllCircles(...(Object.values(at(P, 75)) as [number, number]), [a, b]), true);
  assert.equal(insideAllCircles(...(Object.values(at(P, 0)) as [number, number]), [a, b]), false);
  const t = tighteningOf([a, b], selectCircles([a, b]));
  const fb = fallBackToSmallest(t, { before: 3, after: 0 });
  assert.equal(fb.strategy, "smallest_circle_fallback");
  assert.equal(fb.fallbackReason, "empty_intersection");
  assert.deepEqual(fb.droppedCircles, [{ ...b, reason: "empty_intersection_fallback" }]);
  assert.deepEqual([fb.parcelsBeforeIntersection, fb.parcelsAfterIntersection], [3, 0]);
  // pin equal to a given circle (named): one circle left, the named one
  const same = collectCircles({ pin: { lat: a.lat, lon: a.lon, radiusM: 100 }, circles: [{ lat: a.lat, lng: a.lon, radiusM: 100, portal: "fotocasa" }], defaultRadiusM: 150 });
  assert.deepEqual(same.circles.map((c) => c.portal), ["fotocasa"]);
  // another radius is another circle
  assert.equal(collectCircles({ pin: { lat: a.lat, lon: a.lon, radiusM: 120 }, circles: [{ lat: a.lat, lon: a.lon, radiusM: 100 }], defaultRadiusM: 150 }).circles.length, 2);
  assert.equal(dedupeCircles([a, { ...a, lat: a.lat + 0.5 / 111_320 }]).length, 1);
  assert.ok(collectCircles({ circles: [{ lat: 41.4 }], defaultRadiusM: 150 }).warnings[0].includes("ignored"));
});

// ---------- end to end: radius search ----------
type R = Awaited<ReturnType<typeof findListing>> & { circleTightening?: CircleTightening; radiusM?: number; query: ListingFacts };
const refs = (r: R) => r.candidates.map((c) => c.parcelRef).sort();
const REF = (n: number) => `600000${n}DF3860A`;
/** Parcels along an east-west line from P (metres east): in the circle A (centre P, r 200) / B (centre 250 m east, r 200) as noted. */
function line() {
  const spots: [number, number][] = [[1, 0], [2, 120], [3, 250], [4, 190], [5, 30]];
  return gml(...spots.map(([n, east]) => { const q = at(P, east); return feature(REF(n), q.lat, q.lon, 1965, 24); }));
}
const A = (): PortalCircle => circle(P, 0, 200, "idealista");
const B = (): PortalCircle => circle(P, 250, 200, "fotocasa");

test("two overlapping circles (no top-level pin; lng accepted) narrow the parcels to their intersection", async () => {
  install({ bu: line() });
  const a = A(), b = B();
  const r = (await findListing({ portalCircles: [{ lat: a.lat, lon: a.lon, radiusM: 200, portal: "idealista" }, { lat: b.lat, lng: b.lon, radiusM: 200, portal: "fotocasa" }] }, 10)) as unknown as R;
  assert.deepEqual(refs(r), [REF(2), REF(4)]);
  const t = r.circleTightening!;
  assert.equal(t.strategy, "intersection");
  assert.equal(t.fallbackReason, undefined);
  assert.equal(t.activeCircles.length, 2);
  assert.deepEqual(t.droppedCircles, []);
  assert.equal(t.effectiveRadiusM, 200);
  assert.ok(distanceM(t.effectiveCenter.lat, t.effectiveCenter.lon, a.lat, a.lon) < 0.01, "the first of two equal circles is the fetch region");
  assert.deepEqual([t.parcelsBeforeIntersection, t.parcelsAfterIntersection], [4, 2]); // 1, 2, 4, 5 are in A; only 2 and 4 are in B too
  assert.equal(t.inputCircles.length, 2);
  assert.ok(t.inputCircles.every((c) => "lon" in c && !("lng" in c)));
  assert.ok(!("circleTightening" in r.query), "internal state is not echoed in the query");
  assert.ok(r.warnings.some((w) => /2 portal circles intersect/.test(w)));
  // single circle: the same circle as a plain pin, no narrowing
  install({ bu: line() });
  const one = (await findListing({ portalCircles: [{ lat: a.lat, lon: a.lon, radiusM: 200 }] }, 10)) as unknown as R;
  assert.equal(one.circleTightening!.strategy, "single");
  assert.deepEqual(refs(one), [REF(1), REF(2), REF(4), REF(5)]);
});

test("a far-away outlier circle is dropped and the other two are intersected", async () => {
  install({ bu: line() });
  const a = A(), b = B(), far = circle(P, 40_000, 150, "habitaclia");
  const r = (await findListing({ portalCircles: [far, a, b] }, 10)) as unknown as R;
  assert.deepEqual(refs(r), [REF(2), REF(4)]);
  const t = r.circleTightening!;
  assert.equal(t.strategy, "intersection");
  assert.deepEqual(t.droppedCircles.map((d) => [d.portal, d.reason]), [["habitaclia", "outlier"]]);
  assert.equal(t.inputCircles.length, 3);
  assert.ok(r.warnings.some((w) => /habitaclia.*outlier/.test(w)));
});

test("circles that overlap nothing fall back to the smallest circle (no_overlap)", async () => {
  install({ bu: line() });
  const a = A(), small = circle(P, 5000, 90, "fotocasa");
  const r = (await findListing({ portalCircles: [a, small] }, 10)) as unknown as R;
  const t = r.circleTightening!;
  assert.equal(t.strategy, "smallest_circle_fallback");
  assert.equal(t.fallbackReason, "no_overlap");
  assert.equal(t.effectiveRadiusM, 90);
  assert.deepEqual(t.droppedCircles.map((d) => [d.portal, d.reason]), [["idealista", "no_overlap"]]);
  assert.deepEqual(r.candidates, [], "nothing near the smallest circle");
  assert.equal(r.radiusM, 90);
});

test("overlapping circles with nothing in the intersection fall back to the smallest circle (empty_intersection)", async () => {
  // parcels only in the non-shared parts: 1 at the centre of A, 3 at the centre of B
  const bu = gml(...[[1, 0], [3, 250]].map(([n, east]) => { const q = at(P, east); return feature(REF(n), q.lat, q.lon, 1965, 24); }));
  install({ bu });
  const r = (await findListing({ portalCircles: [A(), B()] }, 10)) as unknown as R;
  const t = r.circleTightening!;
  assert.equal(t.strategy, "smallest_circle_fallback");
  assert.equal(t.fallbackReason, "empty_intersection");
  assert.deepEqual(t.droppedCircles.map((d) => [d.portal, d.reason]), [["fotocasa", "empty_intersection_fallback"]]);
  assert.equal(t.activeCircles.length, 1);
  assert.deepEqual([t.parcelsBeforeIntersection, t.parcelsAfterIntersection], [1, 0]);
  assert.deepEqual(refs(r), [REF(1)], "the parcel inside the smallest circle is kept");
  assert.ok(r.warnings.some((w) => /smallest circle/.test(w)));
});

test("the top-level pin counts as a circle unless it duplicates one; certificates are cut to the intersection too", async () => {
  const q1 = at(P, 120), q2 = at(P, 30);
  install({
    bu: line(),
    icaen: [icaenRow({ latitud: q1.lat, longitud: q1.lon, referencia_cadastral: REF(2) + "0001AA" }), icaenRow({ latitud: q2.lat, longitud: q2.lon, referencia_cadastral: REF(5) + "0001AA", numero: "72" })],
  });
  const a = A(), b = B();
  // pin = circle A given again: one circle less
  const r = (await findListing({ lat: a.lat, lon: a.lon, radiusM: 200, portalCircles: [b, { lat: a.lat, lng: a.lon, radiusM: 200, portal: "idealista" }] }, 10)) as unknown as R;
  assert.equal(r.circleTightening!.inputCircles.length, 2);
  assert.equal(r.circleTightening!.strategy, "intersection");
  assert.deepEqual(refs(r), [REF(2), REF(4)]);
  assert.equal((r as unknown as { certificatesInRadius: number }).certificatesInRadius, 1, "the certificate at 30 m is outside circle B");
  // a pin that is another circle is added
  install({ bu: line() });
  const r2 = (await findListing({ lat: a.lat, lon: a.lon, radiusM: 200, portalCircles: [b] }, 10)) as unknown as R;
  assert.equal(r2.circleTightening!.inputCircles.length, 2);
  assert.deepEqual(refs(r2), [REF(2), REF(4)]);
});

test("backward compatible: no portalCircles and no circle on a duplicate -> no circleTightening, same search as before", async () => {
  install({ bu: line() });
  const r = (await findListing({ lat: P.lat, lon: P.lon, radiusM: 200 }, 10)) as unknown as R;
  assert.ok(!("circleTightening" in r));
  assert.deepEqual(refs(r), [REF(1), REF(2), REF(4), REF(5)]);
});

// ---------- cross-portal duplicates carry circles ----------
const base = { priceEur: 250000, areaM2: 98, floor: "3", rooms: 3, bathrooms: 2 };

test("confident duplicates' circles join the pin and the circles; unconfident ones do not", async () => {
  install({ bu: line() });
  const a = A(), b = B();
  const dup: PortalListing = { ...base, portal: "fotocasa", lat: b.lat, lng: b.lon, radiusM: 200 };
  const stranger: PortalListing = { priceEur: 900000, areaM2: 40, floor: "7", portal: "habitaclia", lat: at(P, 40_000).lat, lon: at(P, 40_000).lon, radiusM: 100 };
  const r = (await findListing({ ...base, lat: a.lat, lon: a.lon, radiusM: 200, crossPortalListings: [stranger, dup] }, 10)) as unknown as R;
  assert.equal(r.circleTightening!.inputCircles.length, 2, "pin + the duplicate's circle, not the stranger's");
  assert.equal(r.circleTightening!.strategy, "intersection");
  assert.equal(r.circleTightening!.inputCircles[1].portal, "fotocasa");
  assert.deepEqual(refs(r), [REF(2), REF(4)]);
  // only a duplicate: it supplies the location itself
  install({ bu: line() });
  const only = (await findListing({ ...base, crossPortalListings: [dup] }, 10)) as unknown as R;
  assert.equal(only.circleTightening!.strategy, "single");
  assert.equal(only.mode, "radius");
  // the same duplicate matched without a pin
  const m = await matchCrossPortal({ ...base }, [dup, stranger]);
  assert.equal(m.circleTightening!.inputCircles.length, 1);
  assert.equal(m.circleTightening!.inputCircles[0].lon, b.lon, "lng became lon");
});

// ---------- MCP surface ----------
async function connect() {
  const server = buildServer();
  const client = new Client({ name: "t", version: "1" });
  const [x, y] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(x), client.connect(y)]);
  return client;
}
const body = (res: unknown) => JSON.parse((res as { content: { text: string }[] }).content[0].text);

test("MCP find_listing_building / identify_listing accept portal_circles with lon or lng and no lat/lon", async () => {
  install({ bu: line() });
  const client = await connect();
  const a = A(), b = B();
  const circles = [{ lat: a.lat, lon: a.lon, radius_m: 200, portal: "idealista" }, { lat: b.lat, lng: b.lon, radius_m: 200, portal: "fotocasa" }];
  const f = body(await client.callTool({ name: "find_listing_building", arguments: { portal_circles: circles, verbosity: "full" } }));
  assert.equal(f.circleTightening.strategy, "intersection");
  assert.deepEqual(f.candidates.map((c: { parcelRef: string }) => c.parcelRef).sort(), [REF(2), REF(4)]);
  // identify_listing: compact by default, keeps a concise circleTightening, no inputCircles echo
  install({ bu: line() });
  const id = body(await client.callTool({ name: "identify_listing", arguments: { portal_circles: circles, max_passes: 2 } }));
  assert.equal(id.circleTightening.strategy, "intersection");
  assert.equal(id.circleTightening.activeCircles.length, 2);
  assert.equal(id.circleTightening.inputCircleCount, 2);
  assert.ok(!("inputCircles" in id.circleTightening));
  assert.deepEqual(id.candidates.map((c: { parcelRef: string }) => c.parcelRef).sort(), [REF(2), REF(4)]);
  // neither lon nor lng: rejected; nothing at all: rejected with a hint
  for (const bad of [[{ lat: 41.4, radius_m: 100 }], [{ lat: 41.4, lon: 2.1, radius_m: 900 }], [{ lat: 41.4, lon: 2.1, radius_m: 0 }]]) {
    const res = await client.callTool({ name: "find_listing_building", arguments: { portal_circles: bad } }).catch((e) => ({ isError: true, content: [{ text: String(e) }] }));
    assert.equal((res as { isError?: boolean }).isError, true, JSON.stringify(bad));
  }
  const none = await client.callTool({ name: "identify_listing", arguments: {} });
  assert.equal(none.isError, true);
  assert.match((none.content as { text: string }[])[0].text, /portal_circles/);
  await client.close();
});

test("MCP match_cross_portal_listings: listing schema takes lng / radius_m / year_built / energy fields, merges and tightens", async () => {
  const client = await connect();
  const res = body(await client.callTool({
    name: "match_cross_portal_listings",
    arguments: {
      target: { price_eur: 250000, area_m2: 98, floor: "3", rooms: 3, lat: 41.4, lon: 2.1, radius_m: 150, portal: "idealista" },
      candidates: [{ price_eur: 250000, area_m2: 98, floor: "3", rooms: 3, bathrooms: 2, portal: "fotocasa", lat: 41.4005, lng: 2.1005, radius_m: 120, year_built: 1965, energy_letter: "e", energy_kwh_m2: 145.2, co2_kg_m2: 30.1, usable_m2: 88, street: "Carrer de Pallars", number: "120" }],
    },
  }));
  assert.equal(res.matches[0].level, "high");
  assert.equal(res.circleTightening.strategy, "intersection");
  assert.deepEqual(res.circleTightening.inputCircles.map((c: PortalCircle) => c.portal), ["idealista", "fotocasa"]);
  assert.equal(res.mergedClues.filled.yearBuilt, 1965);
  assert.equal(res.mergedClues.filled.energyKwhM2, 145.2);
  assert.equal(res.mergedClues.filled.usableM2, 88);
  assert.equal(res.mergedClues.provenance.yearBuilt, "fotocasa");
  assert.equal(res.mergedClues.provenance.areaM2, "target");
  // old-style call: nothing to report beyond what it always returned
  const old = body(await client.callTool({ name: "match_cross_portal_listings", arguments: { target: { price_eur: 250000, area_m2: 82 }, candidates: [{ price_eur: 250000, area_m2: 82 }] } }));
  assert.ok(!("circleTightening" in old) && !("mergedClues" in old));
  await client.close();
});

test("findAssetNeed: portal circles (or a duplicate's circle) load the radius assets like a pin", () => {
  assert.equal(findAssetNeed({}).parcels, false);
  assert.equal(findAssetNeed({ lat: 41.4, lon: 2.1 }).parcels, true);
  assert.equal(findAssetNeed({ portalCircles: [{ lat: 41.4, lng: 2.1 }] }).parcels, true);
  assert.equal(findAssetNeed({ portalCircles: [{ lat: 41.4, lng: 2.1 }] }).barris, true);
  assert.equal(findAssetNeed({ crossPortalListings: [{ lat: 41.4, lng: 2.1, radiusM: 100 }] }).parcels, true);
  assert.equal(findAssetNeed({ crossPortalListings: [{ lat: 41.4, lon: 2.1 }] }).parcels, false, "no radius = no circle");
  assert.equal(findAssetNeed({ certNumber: "ABC123", portalCircles: [{ lat: 41.4, lon: 2.1 }] }).parcels, false);
});

test("toFacts: circles are normalised to lon with a default radius", () => {
  const f = toFacts({ portal_circles: [{ lat: 41.4, lng: 2.1, portal: "x" }, { lat: 41.5, lon: 2.2, radius_m: 80 }], area_type: "built", widen_snapped_pin: true } as Parameters<typeof toFacts>[0]);
  assert.deepEqual(f.portalCircles, [{ lat: 41.4, lon: 2.1, radiusM: undefined, portal: "x" }, { lat: 41.5, lon: 2.2, radiusM: 80, portal: undefined }]);
});

// ---------- identify: passes keep the circles ----------
test("sweepListing: every pass gets the circle inputs and the circle metadata survives the merge and the compact view", async () => {
  const seen: ListingFacts[] = [];
  const tight: CircleTightening = tighteningOf([A(), B()], selectCircles([A(), B()]));
  const run: PassRunner = async (facts) => {
    seen.push(facts);
    const first = seen.length === 1;
    return {
      candidates: [], warnings: [], mode: "radius", ...(first ? { circleTightening: tight, mergedCrossPortalClues: { filled: { yearBuilt: 1965 }, provenance: { yearBuilt: "fotocasa" }, conflicts: [] } } : {}),
      coverage: { filtered: 10, excluded: 0, examined: 5, unexamined: 5 },
      pagination: { examinedRefs: [first ? "AAAAAAAAAAAAAA" : "BBBBBBBBBBBBBB"], nextExcludeRefs: [], hasMore: first },
    };
  };
  const facts: ListingFacts = { portalCircles: [A(), B()], crossPortalListings: [{ portal: "fotocasa", lat: 1, lon: 1, radiusM: 100 }] };
  const r = await sweepListing(facts, run, { top: 3, maxPasses: 3 });
  assert.equal(seen.length, 2);
  assert.ok(seen.every((f) => f.portalCircles?.length === 2 && f.crossPortalListings?.length === 1));
  assert.equal((r as { circleTightening?: CircleTightening }).circleTightening!.strategy, "intersection", "kept although the last pass lacks it");
  assert.ok((r as { mergedCrossPortalClues?: unknown }).mergedCrossPortalClues);
  const c = compactResult(r as never) as { circleTightening: Record<string, unknown>; mergedCrossPortalClues: unknown };
  assert.equal(c.circleTightening.inputCircleCount, 2);
  assert.ok(!("inputCircles" in c.circleTightening));
  assert.ok(c.mergedCrossPortalClues);
});

// ---------- complementary clue merging ----------
const mk = (l: PortalListing, p?: string) => ({ ...l, portal: p ?? l.portal });
const m = (index: number, level: ListingMatch["level"], probability: number): ListingMatch => ({ index, level, probability, agreements: [], conflicts: [], photo: "x" });

test("mergeCrossPortalClues fills year, built / usable m², energy, floor, rooms, baths and the leaked address, with provenance", () => {
  const target: PortalListing = mk({ priceEur: 250000, usableM2: 88, energyLetter: "E" }, "idealista");
  const fotocasa = mk({ areaM2: 98, yearBuilt: 1965, energyKwhM2: 145.2, co2KgM2: 30.1, floor: "3º", rooms: 3, bathrooms: 2, street: "Carrer de Pallars", number: "120", postalCode: "08018" }, "fotocasa");
  const habitaclia = mk({ areaM2: 98, floor: "tercera", rooms: 3, title: "Piso en Carrer de Mallorca 9" }, "habitaclia");
  const low = mk({ yearBuilt: 1900, energyKwhM2: 999 }, "pisos.com");
  const r = mergeCrossPortalClues(target, [fotocasa, habitaclia, low], [m(1, "medium", 0.7), m(0, "high", 0.95), m(2, "low", 0.2)]);
  assert.deepEqual(r.filled, {
    yearBuilt: 1965, areaM2: 98, energyKwhM2: 145.2, co2KgM2: 30.1, floor: "3º", rooms: 3, bathrooms: 2,
    street: "Carrer de Pallars", number: "120", address: "Carrer de Pallars 120", postalCode: "08018",
  });
  assert.equal(r.values.usableM2, 88);
  assert.equal(r.values.energyLetter, "E");
  assert.equal(r.provenance.usableM2, "target");
  assert.equal(r.provenance.energyLetter, "target");
  for (const f of ["yearBuilt", "areaM2", "energyKwhM2", "co2KgM2", "floor", "rooms", "bathrooms", "street", "number", "postalCode", "address"]) assert.equal(r.provenance[f], "fotocasa", f);
  // the low-confidence listing contributed nothing and caused no conflict
  assert.ok(!r.conflicts.some((c) => c.alternativePortal === "pisos.com"));
  // the other confident one disagrees on the street (and says nothing else new): recorded, not applied
  assert.deepEqual(r.conflicts.filter((c) => c.field === "street"), [{ field: "street", chosen: "Carrer de Pallars", chosenPortal: "fotocasa", alternative: "Carrer de Mallorca", alternativePortal: "habitaclia" }]);
  // same floor written differently, same area: no conflict
  assert.ok(!r.conflicts.some((c) => c.field === "floor" || c.field === "areaM2"));
});

test("mergeCrossPortalClues: the target's own value wins a conflict, ties between duplicates go to the more probable one", () => {
  const target = mk({ areaM2: 98, yearBuilt: 1965, rooms: 3, floor: "3" }, "idealista");
  const a = mk({ areaM2: 120, yearBuilt: 1970, rooms: 4, energyLetter: "D", energyKwhM2: 100 }, "fotocasa");
  const b = mk({ energyLetter: "F", energyKwhM2: 100.2 }, "habitaclia");
  const r = mergeCrossPortalClues(target, [a, b], [m(0, "medium", 0.65), m(1, "high", 0.95)]);
  assert.equal(r.values.areaM2, 98);
  assert.equal(r.values.yearBuilt, 1965);
  assert.equal(r.provenance.rooms, "target");
  assert.deepEqual(r.conflicts.find((c) => c.field === "areaM2"), { field: "areaM2", chosen: 98, chosenPortal: "target", alternative: 120, alternativePortal: "fotocasa" });
  assert.ok(r.conflicts.some((c) => c.field === "rooms" && c.alternative === 4));
  // habitaclia (0.95) outranks fotocasa (0.65) for the energy letter; kWh 100 vs 100.2 is the same figure at portal precision
  assert.deepEqual([r.values.energyLetter, r.provenance.energyLetter], ["F", "habitaclia"]);
  assert.ok(r.conflicts.some((c) => c.field === "energyLetter" && c.chosenPortal === "habitaclia" && c.alternative === "D"));
  assert.ok(!r.conflicts.some((c) => c.field === "energyKwhM2"));
  assert.equal(r.values.energyKwhM2, 100.2);
  assert.deepEqual(r.filled, { energyLetter: "F", energyKwhM2: 100.2 });
});

test("mergeCrossPortalClues: a house number completes the target's street; circles of the target and confident duplicates are collected", () => {
  const target = mk({ street: "Carrer de Pallars", lat: 41.4, lon: 2.1, radiusM: 100 }, "idealista");
  const dup = mk({ title: "Piso en Carrer de Pallars, 120", lat: 41.4005, lng: 2.1005, radiusM: 100 }, "fotocasa");
  const unsure = mk({ lat: 41.9, lon: 2.9, radiusM: 100 }, "yaencontre");
  const r = mergeCrossPortalClues(target, [dup, unsure], [m(0, "high", 0.97), m(1, "low", 0.1)]);
  assert.deepEqual(r.filled, { number: "120", address: "Carrer de Pallars 120" });
  assert.equal(r.provenance.street, "target");
  assert.equal(r.provenance.address, "fotocasa");
  assert.deepEqual(r.circles.map((c) => c.portal), ["idealista", "fotocasa"]);
  assert.equal(r.circles[1].lon, 2.1005);
  // nothing in common: nothing merged
  const empty = mergeCrossPortalClues({ priceEur: 1 }, [{ priceEur: 1 }], [m(0, "high", 0.99)]);
  assert.deepEqual([empty.filled, empty.conflicts, empty.circles], [{}, [], []]);
});

test("matchCrossPortal returns mergedClues only when something was merged or disagreed", async () => {
  const target: PortalListing = { priceEur: 250000, areaM2: 82, rooms: 3, bathrooms: 1, floor: "3º", agency: "Finques Martí SL" };
  const dup: PortalListing = { url: "https://www.fotocasa.es/x", priceEur: 249900, areaM2: 83, rooms: 3, bathrooms: 1, floor: "tercera", agency: "Martí Immobiliària", yearBuilt: 1980 };
  const r = await matchCrossPortal(target, [dup]);
  assert.equal(r.matches[0].level, "high");
  assert.deepEqual(r.mergedClues!.filled, { yearBuilt: 1980 });
  assert.equal(r.mergedClues!.provenance.yearBuilt, "fotocasa");
  assert.ok(!("circleTightening" in r));
  const same = await matchCrossPortal(target, [{ ...dup, yearBuilt: undefined }]);
  assert.ok(!("mergedClues" in same));
  assert.equal(scoreMatch(target, dup).level, "high", "matching itself is unchanged");
});

test("applyMergedClues never overwrites, keeps a useful-only area as usable, and ignores placeholder energy", () => {
  const filled = { yearBuilt: 1965, areaM2: 98, usableM2: 88, energyLetter: "e", energyKwhM2: 999, co2KgM2: 30, floor: "3", rooms: 3, bathrooms: 2 };
  const clues = { filled, values: filled, provenance: {}, conflicts: [], circles: [] };
  const out = applyMergedClues({ areaM2: 90, areaType: "useful", yearBuilt: 1950 }, clues);
  assert.deepEqual([out.yearBuilt, out.areaM2, out.areaType, out.usableM2], [1950, 98, "built", 90]);
  assert.equal(out.energyKwhM2, undefined, "999 is a sentinel");
  assert.equal(out.co2KgM2, 30);
  assert.equal(out.energyLetter, "E");
  assert.deepEqual([out.floor, out.rooms, out.bathrooms], ["3", 3, 2]);
  const plain = applyMergedClues({}, clues);
  assert.deepEqual([plain.areaM2, plain.usableM2], [98, 88]);
  assert.equal(applyMergedClues({ rooms: 1 }, undefined).rooms, 1);
});

// ---------- merged clues drive the ranking ----------
test("findListing scores with the clues a duplicate adds: its kWh / CO₂ pick the right flat, and the result says where they came from", async () => {
  const rows = () => [
    icaenRow({ adre_a: "Carrer de PALLARS 118", numero: "118", referencia_cadastral: "1111111DF3811A0001AA", energia_prim_ria_no_renovable: "145.00", emissions_de_co2: "30.00" }),
    icaenRow({ adre_a: "Carrer de PALLARS 120", numero: "120", referencia_cadastral: "2222222DF3811A0001AA", energia_prim_ria_no_renovable: "212.40", emissions_de_co2: "44.10" }),
  ];
  const facts: ListingFacts = { street: "Carrer de Pallars", priceEur: 250000, areaM2: 98, floor: "3", rooms: 3, bathrooms: 2 };
  install({ icaen: rows() });
  const without = (await findListing(facts, 5)) as unknown as R & { mergedCrossPortalClues?: unknown };
  assert.equal(without.candidates[0].score, without.candidates[1].score, "a tie without the energy figures");
  assert.ok(!("mergedCrossPortalClues" in without));
  const dup: PortalListing = { ...facts, portal: "fotocasa", energyKwhM2: 212.4, co2KgM2: 44.1, energyLetter: "F", yearBuilt: 1965, usableM2: 88, street: undefined };
  install({ icaen: rows() });
  const r = (await findListing({ ...facts, crossPortalListings: [dup] }, 5)) as unknown as R & { mergedCrossPortalClues: { filled: Record<string, unknown>; provenance: Record<string, string> } };
  assert.equal(r.candidates[0].number, "120");
  assert.ok(r.candidates[0].reasons!.some((x) => /kWh\/m² exact/.test(x)));
  assert.equal(r.candidates[0].confidence, "high");
  assert.deepEqual(r.mergedCrossPortalClues.filled, { yearBuilt: 1965, usableM2: 88, energyLetter: "F", energyKwhM2: 212.4, co2KgM2: 44.1 });
  assert.equal(r.mergedCrossPortalClues.provenance.energyKwhM2, "fotocasa");
  assert.equal(r.query.energyKwhM2, 212.4, "the merged value is what was scored");
  assert.equal(r.query.areaM2, 98, "the target's own value is untouched");
});

test("a leaked street still scores the leaked number as before, and fills the missing street only when there is no location", async () => {
  install({ icaen: [icaenRow({ adre_a: "Carrer de PALLARS 118", numero: "118", referencia_cadastral: "1111111DF3811A0001AA" }), icaenRow({ adre_a: "Carrer de PALLARS 120", numero: "120", referencia_cadastral: "2222222DF3811A0001AA" })] });
  const r = (await findListing({ priceEur: 250000, areaM2: 98, floor: "3", rooms: 3, crossPortalListings: [{ priceEur: 250000, areaM2: 98, floor: "3", rooms: 3, street: "Carrer de Pallars", number: "120" }] }, 5)) as unknown as R & { mergedCrossPortalClues: { filled: Record<string, unknown> } };
  assert.equal(r.mode, "street");
  assert.equal(r.candidates[0].number, "120");
  assert.ok(r.candidates[0].reasons!.some((x) => /address matches Carrer de Pallars 120/.test(x)));
  assert.deepEqual(r.mergedCrossPortalClues.filled, { street: "Carrer de Pallars", number: "120", address: "Carrer de Pallars 120" });
});
