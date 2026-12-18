// Named places -> anchors -> walking-distance likelihood. All network stubbed.
import { test, afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { extractPlaces, resolvePlaces, scoreSpatial, overpassQuery, matchOverpass, walkingM, OSM, Anchor } from "../spatialLikelihood.js";
import { setTransitData } from "../poi.js";
import { clearMemoryCache } from "../cache.js";
import { Budget } from "../http.js";
import { findListing } from "../findListing.js";
import { install, restoreFetch, icaenRow } from "./fixtures.js";

const realFetch = globalThis.fetch;
const gap = OSM.nominatimGapMs;
beforeEach(() => { OSM.nominatimGapMs = 0; clearMemoryCache(); });
afterEach(() => { globalThis.fetch = realFetch; OSM.nominatimGapMs = gap; setTransitData(undefined); restoreFetch(); });

const by = (text: string) => Object.fromEntries(extractPlaces(text).map((p) => [p.name, p]));

test("extracts es / ca / en places with their cue", () => {
  const a = by("A 5 minutos andando del Mercat del Clot, junto al Parc de la Ciutadella y cerca del Hospital de Sant Pau.");
  assert.deepEqual([a["Mercat del Clot"].type, a["Mercat del Clot"].cue, a["Mercat del Clot"].minutes, a["Mercat del Clot"].maxWalkM], ["market", "walk", 5, 400]);
  assert.equal(a["Parc de la Ciutadella"].cue, "next");
  assert.equal(a["Hospital de Sant Pau"].cue, "near");
  const b = by("Metro L5 Sant Pau, bus H8/V23 y Mercadona al lado. Plaça de la Sagrada Família a prop.");
  assert.equal(b["Sant Pau"].type, "metro");
  assert.deepEqual(b["bus H8/V23"].lines, ["H8", "V23"]);
  assert.equal(b["Mercadona"].type, "supermarket");
  assert.ok(Object.values(b).some((p) => /Sagrada Fam/.test(p.name)));
  const c = by("3 min from Park Güell, near the FGC Gràcia station");
  assert.deepEqual([c["Park Güell"].type, c["Park Güell"].minutes], ["landmark", 3]);
  assert.equal(c["Gràcia"].type, "fgc");
  assert.equal(extractPlaces("a 5 min andando del metro Sagrada Família")[0].minutes, 5);
  assert.deepEqual(extractPlaces("Piso luminoso con bus a 2 min"), []);
  assert.deepEqual(extractPlaces(undefined), []);
});

const stub = (handler: (url: string) => Response) => {
  const calls: string[] = [];
  globalThis.fetch = (async (u: string) => { calls.push(String(u)); return handler(String(u)); }) as unknown as typeof fetch;
  return calls;
};
const json = (x: unknown) => new Response(JSON.stringify(x), { status: 200 });

test("resolution order: transit file first, then Nominatim (bounded to Barcelona), then one Overpass batch", async () => {
  setTransitData({ v: 1, p: [["Sant Pau", "metro", 41.414, 2.174]] });
  const calls = stub((u) =>
    u.includes("nominatim") ? json([{ lat: "41.4074", lon: "2.1887" }, { lat: "40.0", lon: "-3.0" }])
      : json({ elements: [{ lat: 41.41, lon: 2.19, tags: { highway: "bus_stop", route_ref: "H8;6" } }, { center: { lat: 41.409, lon: 2.188 }, tags: { shop: "supermarket", name: "Mercadona" } }] }));
  const budget = new Budget();
  const r = await resolvePlaces(extractPlaces("metro L5 Sant Pau, cerca del Mercat del Clot, bus H8, Mercadona"), budget);
  assert.deepEqual(r.anchors.map((a) => a.source).sort(), ["nominatim", "overpass", "overpass", "transit"]);
  assert.equal(calls.length, 2);
  assert.equal(budget.used, 2);
  assert.match(decodeURIComponent(calls[0]), /bounded=1/);
  assert.match(calls[0], /viewbox=2\.05/);
  assert.equal(r.unresolved.length, 0);
});

test("rate-limited OSM degrades to unresolved places with warnings, without retries", async () => {
  const calls = stub(() => new Response("slow down", { status: 429 }));
  const r = await resolvePlaces(extractPlaces("cerca del Mercat del Clot y del Parc de la Ciutadella"), new Budget());
  assert.equal(r.anchors.length, 0);
  assert.equal(r.unresolved.length, 2);
  assert.equal(calls.length, 2); // one Nominatim (then stop), one Overpass
  assert.equal(r.warnings.length, 2);
  clearMemoryCache();
  const none = await resolvePlaces(extractPlaces("cerca del Mercat de Sants"), new Budget(5), { keepFree: 5 });
  assert.equal(none.unresolved.length, 1);
  assert.equal(calls.length, 2);
});

test("Overpass query is escaped and results are matched per place", () => {
  const places = extractPlaces('bus V23, Mercadona, Mercat del Clot');
  const q = overpassQuery(places);
  assert.match(q, /route_ref"~"\(\^\|;\) \?V23/);
  assert.match(q, /\["shop"="supermarket"\]/);
  assert.equal(matchOverpass(places.find((p) => p.type === "bus")!, [{ lat: 41.4, lon: 2.18, tags: { highway: "bus_stop", route_ref: "V230" } }]).length, 0);
});

const anchor = (o: Partial<Anchor>): Anchor => ({ name: "X", type: "market", cue: "walk", maxWalkM: 400, points: [{ lat: 41.4, lon: 2.18 }], source: "nominatim", ...o });

test("likelihood falls smoothly with walking distance and the log-odds are bounded", () => {
  assert.ok(Math.abs(walkingM(100) - 128) < 1e-9);
  const at = (m: number) => scoreSpatial([anchor({})], 41.4 + m / 111_320, 2.18);
  assert.equal(at(100).likelihood, 1);
  assert.equal(at(100).anchors[0].walkM, 128);
  assert.ok(at(100).logOdds > at(400).logOdds && at(400).logOdds > at(900).logOdds);
  assert.ok(at(900).logOdds < 0);
  const many = scoreSpatial(Array.from({ length: 6 }, () => anchor({})), 41.5, 2.18);
  assert.ok(many.logOdds >= Math.log(0.1) - 0.01);
});

test("find_listing_building: the candidate within the claimed walk ranks first and spatialMap is returned", async () => {
  const row = (numero: string, ref: string, lat: number) => icaenRow({ adre_a: `Carrer de HUELVA ${numero}`, numero, referencia_cadastral: ref + "0001AA", latitud: lat, longitud: 2.18 });
  install({ icaen: [row("10", "1111111DF3811A", 41.42), row("12", "2222222DF3811A", 41.4085)] });
  const inner = globalThis.fetch;
  globalThis.fetch = (async (u: string, i?: RequestInit) => (String(u).includes("nominatim") ? json([{ lat: "41.408", lon: "2.18" }]) : inner(u, i))) as unknown as typeof fetch;
  const r = (await findListing({ street: "Carrer de Huelva", description: "A 3 min andando del Mercat del Clot" }, 5)) as any;
  assert.equal(r.candidates[0].number, "12");
  assert.equal(r.candidates[0].spatial.likelihood, 1);
  assert.ok(r.candidates[1].spatial.likelihood < 0.1);
  assert.ok(r.candidates[0].evidence.some((e: { signal: string }) => /spatial map/.test(e.signal)));
  assert.equal(r.spatialMap.anchors[0].name, "Mercat del Clot");
  assert.equal(r.spatialMap.anchors[0].walkingRadiusM, 240);
  assert.equal(r.spatialMap.anchors[0].straightRadiusM, 188);
  assert.ok(!r.warnings.some((w: string) => /Could not place/.test(w)));
  assert.ok(r.subrequestsUsed <= 45);
});

test("a place already scored by the walking-time step is mapped but not counted twice", async () => {
  setTransitData({ v: 1, p: [["Verdaguer", "metro", 41.399, 2.168]] });
  install({ icaen: [icaenRow({ adre_a: "Carrer de HUELVA 10", numero: "10", latitud: 41.399, longitud: 2.168 })] });
  const r = (await findListing({ street: "Carrer de Huelva", description: "Junto al metro Verdaguer" }, 5)) as any;
  assert.equal(r.spatialMap.anchors[0].scored, false);
  assert.equal(r.candidates[0].spatial, undefined);
  assert.equal(r.candidates[0].evidence.filter((e: { signal: string }) => /Verdaguer|spatial/.test(e.signal)).length, 1);
});
