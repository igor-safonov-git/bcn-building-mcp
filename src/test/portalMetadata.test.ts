// Pin quality, page metadata and community-fee signal. All network stubbed.
import { test, afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { assessPin, decimals, inspectMetadata, communityFeeHint, communityFeeLr } from "../portalMetadata.js";
import { OSM } from "../spatialLikelihood.js";
import { findListing } from "../findListing.js";
import { install, restoreFetch, callsTo, feature, gml, dnprc, flatsTo, icaenRow, world } from "./fixtures.js";

const gap = OSM.nominatimGapMs;
beforeEach(() => { OSM.nominatimGapMs = 0; });
afterEach(() => { OSM.nominatimGapMs = gap; restoreFetch(); });

const P = { lat: 41.403512, lon: 2.174388 };

test("pin quality classes", () => {
  assert.equal(decimals(41.4), 1);
  assert.equal(decimals(41.403512), 6);
  assert.deepEqual(assessPin(P, 150), { quality: "exact", snappedLikely: false, effectiveRadiusM: 150, reasons: [] });
  const low = assessPin({ lat: 41.404, lon: 2.174 }, 150);
  assert.deepEqual([low.quality, low.snappedLikely, low.effectiveRadiusM], ["low_precision", true, 250]);
  assert.equal(assessPin({ lat: 41.4, lon: 2.17 }, 100).effectiveRadiusM, 300);
  assert.equal(assessPin({ lat: 40.99, lon: 1.99 }, 150).effectiveRadiusM, 150); // outside Barcelona: reported only
  const hidden = assessPin({ ...P, showAddress: false }, 150);
  assert.deepEqual([hidden.quality, hidden.effectiveRadiusM], ["approximate", 250]);
  const st = assessPin({ ...P, streetPoints: [{ ...P }] }, 150);
  assert.deepEqual([st.quality, st.effectiveRadiusM], ["street_centroid", 300]);
  assert.equal(assessPin({ ...P, neighborhoodPoints: [{ ...P }] }, 150).effectiveRadiusM, 300);
  const far = assessPin({ ...P, buildings: [{ south: P.lat + 0.0003, north: P.lat + 0.0005, west: P.lon, east: P.lon + 0.0002 }] }, 150);
  assert.ok(far.snappedLikely && /from the nearest building/.test(far.reasons[0]));
  assert.equal(assessPin({ ...P, buildings: [{ south: P.lat - 0.0001, north: P.lat + 0.0001, west: P.lon - 0.0001, east: P.lon + 0.0001 }] }, 150).quality, "exact");
  assert.equal(assessPin({ ...P, showAddress: false }, 300).effectiveRadiusM, 300);
});

test("portal metadata inspection", () => {
  const m = inspectMetadata({ portal: "idealista", rawMeta: { "show_address": "false", gastosComunidad: "95 €/mes", barrio: "El Clot" }, jsonLd: '{"@type":"Apartment","numberOfRooms":2}' });
  assert.equal(m.showAddress, false);
  assert.equal(m.communityFeeEur, 95);
  assert.equal(m.neighborhood, "El Clot");
  assert.equal(m.listing.rooms, 2);
  assert.equal(inspectMetadata({ showAddress: false, rawMeta: { street: "Carrer X 1" } }).listing.address, undefined);
  assert.deepEqual(inspectMetadata(undefined).listing, {});
  assert.doesNotThrow(() => inspectMetadata({ jsonLd: "{broken" }));
});

test("community fee calibration", () => {
  assert.equal(communityFeeHint(25), "no_elevator");
  assert.equal(communityFeeHint(60), "neutral");
  assert.equal(communityFeeHint(90), "elevator");
  assert.equal(communityFeeHint(150), "services");
  assert.equal(communityFeeHint(90, 6), "neutral"); // few owners: a high fee says less
  const tall = ["1", "2", "3", "4", "5", "6"], low = ["1", "2"];
  assert.ok(communityFeeLr(25, low).lr > 1 && communityFeeLr(25, tall).lr < 1);
  assert.ok(communityFeeLr(90, tall, 20).lr > 1 && communityFeeLr(90, low, 20).lr < 1);
  assert.ok(communityFeeLr(150, tall, 40).lr > communityFeeLr(90, tall, 40).lr);
  assert.equal(communityFeeLr(60, tall).lr, 1);
  assert.equal(communityFeeLr(90, undefined).lr, 1);
});

const A = "1111111DF3811A", B = "2222222DF3811A";
function twoParcels(pin: { lat: number; lon: number }) {
  install({
    bu: gml(feature(A, pin.lat, pin.lon, 1965), feature(B, pin.lat + 0.0004, pin.lon, 1965)),
    dnprc: { [A]: dnprc(A, "HUELVA", "10", flatsTo(2, 98)), [B]: dnprc(B, "HUELVA", "12", flatsTo(7, 98)) },
  });
}

test("radius mode: community fee ranks the walk-up or the lift building; top-level fee beats metadata", async () => {
  twoParcels(P);
  const lift = (await findListing({ ...P, communityFeeEur: 95 }, 5)) as any;
  assert.equal(lift.candidates[0].parcelRef, B);
  assert.equal(lift.communityFee.hint, "elevator");
  assert.ok(lift.candidates[0].evidence.some((e: { signal: string }) => /community fee/.test(e.signal)));
  twoParcels(P);
  const walk = (await findListing({ ...P, portalMetadata: { communityFeeEur: 25 } }, 5)) as any;
  assert.equal(walk.candidates[0].parcelRef, A);
  assert.ok(walk.candidates[0].reasons.some((x: string) => /walk-up/.test(x)));
});

test("widening: opt-in or hidden address widens the default radius; an explicit radius is kept", async () => {
  const q = { lat: 41.392, lon: 2.161 };
  twoParcels(q);
  const off = (await findListing({ ...q }, 5)) as any;
  assert.equal(off.radiusM, 150);
  assert.equal(off.pinQuality.quality, "low_precision");
  assert.ok(off.warnings.some((w: string) => /Consider radius_m=300/.test(w)));
  twoParcels({ lat: 41.393, lon: 2.162 });
  const on = (await findListing({ lat: 41.393, lon: 2.162, widenSnappedPin: true }, 5)) as any;
  assert.equal(on.radiusM, 250);
  assert.equal(on.pinQuality.effectiveRadiusM, 250);
  assert.equal(callsTo("wfsBU"), 4);
  twoParcels({ lat: 41.394001, lon: 2.163001 });
  const hidden = (await findListing({ lat: 41.394001, lon: 2.163001, portalMetadata: { showAddress: false } }, 5)) as any;
  assert.equal(hidden.radiusM, 250);
  twoParcels({ lat: 41.395, lon: 2.164 });
  const explicit = (await findListing({ lat: 41.395, lon: 2.164, radiusM: 100, widenSnappedPin: true }, 5)) as any;
  assert.equal(explicit.radiusM, 100);
});

test("a pin in open space is re-searched once with a wider circle", async () => {
  const pin = { lat: 41.381234, lon: 2.151234 };
  install({ bu: gml(feature(A, pin.lat + 0.0005, pin.lon, 1965)), dnprc: { [A]: dnprc(A, "HUELVA", "10", flatsTo(3, 90)) } });
  const r = (await findListing({ ...pin, widenSnappedPin: true }, 5)) as any;
  assert.equal(r.radiusM, 250);
  assert.equal(r.pinQuality.quality, "approximate");
  assert.equal(callsTo("wfsBU"), 1 + 4);
  assert.equal(callsTo("transparenciacatalunya"), 2);
});

test("worst case (all new signals at once, many parcels) stays within 45 subrequests", async () => {
  process.env.MAPILLARY_ACCESS_TOKEN = "t";
  const pin = { lat: 41.3705, lon: 2.1405 };
  const refs = Array.from({ length: 60 }, (_, i) => `${String(5000000 + i)}DF3811A`);
  install({ bu: gml(...refs.map((ref, i) => feature(ref, pin.lat + (i % 8) * 0.00012, pin.lon + Math.floor(i / 8) * 0.00012, 1965))), icaen: [icaenRow({ latitud: pin.lat, longitud: pin.lon })] });
  const inner = globalThis.fetch;
  let extra = 0;
  globalThis.fetch = (async (u: string, i?: RequestInit) => {
    if (/nominatim|overpass|icgc|mapillary/.test(String(u))) { extra++; return new Response("x", { status: 500 }); }
    return inner(u, i);
  }) as unknown as typeof fetch;
  try {
    const r = await findListing({
      ...pin, street: "Carrer de Huelva", widenSnappedPin: true, communityFeeEur: 90, orientation: "south", yearBuilt: 1965,
      description: "Muy luminoso, cerca del Mercat del Clot, Parc de la Ciutadella, bus H8, 2 min from Verdaguer, above a pharmacy",
    }, 10);
    assert.ok(r.subrequestsUsed <= 45);
    assert.equal(world.calls.length + extra, r.subrequestsUsed);
    assert.ok(extra >= 3, `the new signals kept a share of the budget (${extra})`);
  } finally {
    delete process.env.MAPILLARY_ACCESS_TOKEN;
  }
});
