// Live-testing feedback (7 items). All network stubbed.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { install, restoreFetch, icaenRow, feature, gml, dnprc, flatsTo, callsTo, world, U } from "./fixtures.js";
import { findListing, confidenceFor, ListingFacts, CandidateBuilding } from "../findListing.js";
import { yearTier } from "../listingRadius.js";
import { Budget, getText } from "../http.js";
import { queryRef, cadastreYear, coordsFromRef, parcelFromCoords } from "../cadastre.js";
import { fetchAddresses } from "../cadastreAddress.js";
import { clearMemoryCache } from "../cache.js";
import { setTransitData, nearestStops } from "../poi.js";
import { screen } from "../screen.js";

afterEach(() => { restoreFetch(); setTransitData(undefined); });

const A = "1000001DF3810A", B = "1000002DF3810A", C = "1000003DF3810A";
const cert = (ref: string, numero: string, kwh: string, co2: string, extra: Record<string, string> = {}) =>
  icaenRow({ referencia_cadastral: ref + "0001AA", numero, energia_prim_ria_no_renovable: kwh, emissions_de_co2: co2, ...extra });
const by = (cands: CandidateBuilding[], number: string) => cands.find((c) => c.number === number)!;

// ---------- 1. "high" confidence ----------
const valueFacts: ListingFacts = { energyKwhM2: 143.02, co2KgM2: 29.95, postalCode: "08020", areaM2: 80, areaType: "useful", floor: "3" };

test("1: value search — exact kWh+CO₂ is high, ±2% runners-up are medium and say why", async () => {
  install({ icaen: [cert(A, "10", "143.02", "29.95"), cert(B, "256", "143.14", "29.95"), cert(C, "183", "140.74", "29.95")] });
  const r = await findListing(valueFacts, 10);
  assert.equal(by(r.candidates, "10").confidence, "high");
  assert.match(by(r.candidates, "10").confidenceWhy!, /exactly/);
  for (const n of ["256", "183"]) {
    assert.equal(by(r.candidates, n).confidence, "medium", n);
    assert.match(by(r.candidates, n).confidenceWhy!, /±2% near-match.*not an exact match/);
  }
});

// changed on purpose: `high` needs an exact certificate match, a unique near pair is no longer enough
test("1: a near pair matching only ONE building is ranked up but not high; an exact one is high", async () => {
  install({ icaen: [cert(B, "256", "143.14", "29.95")] });
  const r = await findListing(valueFacts, 10);
  assert.equal(r.candidates[0].confidence, "medium");
  assert.equal(r.candidates[0].rarity?.count, 1);
  clearMemoryCache();
  install({ icaen: [cert(B, "256", String(valueFacts.energyKwhM2), String(valueFacts.co2KgM2))] });
  const x = await findListing(valueFacts, 10);
  assert.equal(x.candidates[0].confidence, "high");
  assert.match(x.candidates[0].confidenceWhy!, /only 1 building/);
});

test("1: exact kWh with a ±2% CO₂ is a near-match, even with area and floor", () => {
  const f: ListingFacts = { energyKwhM2: 145, co2KgM2: 30 };
  assert.equal(confidenceFor({ kwh: "exact", co2: "close", area: "fits", floor: "match" }, undefined, f).confidence, "medium");
  assert.equal(confidenceFor({ kwh: "exact", co2: "exact" }, undefined, f).confidence, "high");
});

// ---------- 2. relativeShare ----------
test("2: every candidate has relativeShare (= probability) and the response explains it", async () => {
  install({ icaen: [cert(A, "10", "143.02", "29.95"), cert(B, "256", "143.14", "29.95")] });
  const r = await findListing(valueFacts, 10);
  for (const c of r.candidates) assert.equal(c.relativeShare, c.probability);
  assert.ok(Math.abs(r.candidates.reduce((a, c) => a + c.relativeShare!, 0) - 1) < 0.01);
  assert.match(r.scoringNote, /relativeShare.*NOT an absolute certainty/);
  assert.doesNotMatch(r.scoringNote, /PARTIAL/);
});

// ---------- 3. tourist flats ----------
const hut = [{ CARRER: "HUELVA", NUM1: "10", LATITUD_Y: "41.4", LONGITUD_X: "2.1", NUMERO_REGISTRE_GENERALITAT: "HUTB-000001" }];
const two = () => [cert(A, "10", "145.00", "30.00"), cert(B, "12", "145.00", "30.00")];
const huelva: ListingFacts = { street: "Carrer de Huelva", energyKwhM2: 145, co2KgM2: 30 };

test("3: by default a tourist flat is reported but changes no score, evidence or order", async () => {
  install({ icaen: two(), hut: [] });
  const clean = await findListing(huelva, 10);
  install({ icaen: two(), hut });
  const r = await findListing(huelva, 10);
  const c = by(r.candidates, "10");
  assert.deepEqual(c.touristFlats, { count: 1, registrations: ["HUTB-000001"] });
  assert.equal(by(r.candidates, "12").touristFlats!.count, 0);
  assert.equal(c.bestScore, by(clean.candidates, "10").bestScore);
  assert.equal(c.relativeShare, by(clean.candidates, "10").relativeShare);
  assert.ok(!c.evidence!.some((e) => /tourist/.test(e.signal)));
});

test("3: avoid_tourist_flats=true applies the penalty", async () => {
  install({ icaen: two(), hut });
  const r = await findListing({ ...huelva, avoidTouristFlats: true }, 10);
  assert.equal(r.candidates[0].number, "12");
  assert.ok(by(r.candidates, "10").evidence!.some((e) => /tourist/.test(e.signal) && e.lr < 1));
});

test("3: a certificate-number lookup reports tourist flats too", async () => {
  install({ icaen: [cert(A, "10", "145.00", "30.00")], hut });
  const r = await findListing({ certNumber: "ABC123", avoidTouristFlats: true }, 10);
  assert.equal(r.candidates[0].touristFlats!.count, 1);
  assert.ok(!r.candidates[0].evidence!.some((e) => /tourist/.test(e.signal)));
});

// ---------- 4. empty value search ----------
for (const postalCode of [undefined, "08026"]) {
  test(`4: value search with no certificate warns (postal_code ${postalCode ?? "none"})`, async () => {
    install({ icaen: [] });
    const r = await findListing({ energyKwhM2: 500, co2KgM2: 75, postalCode }, 10);
    assert.equal((r as { certificatesMatched: number }).certificatesMatched, 0);
    const w = r.warnings.find((x) => /No ICAEN certificate matched those energy figures/.test(x))!;
    assert.match(w, /rounded, estimated or not yet registered/);
    assert.match(w, /radius search \(lat \+ lon \+ radius_m\) or a street search/);
  });
}

test("4: certificates that are all excluded also warn; a normal result does not", async () => {
  install({ icaen: [cert(A, "10", "145.00", "30.00")] });
  const none = await findListing({ energyKwhM2: 145, co2KgM2: 30, excludeNumbers: ["10"] }, 10);
  assert.ok(none.warnings.some((w) => /No candidates: 1 ICAEN certificate/.test(w)));
  install({ icaen: [cert(A, "10", "145.00", "30.00")] });
  const ok = await findListing({ energyKwhM2: 145, co2KgM2: 30 }, 10);
  assert.ok(!ok.warnings.some((w) => /No ICAEN certificate matched|No candidates/.test(w)));
});

// ---------- 5. radius coverage and year priority ----------
const north = (m: number) => 41.4 + m / 111_320;
const flats = (m2: number): U[] => flatsTo(8, m2);
/** The shared fixture stamps every unit 1965; set the Cadastre year wanted. */
const built = (year: number, xml: string) => xml.replaceAll("<ant>1965</ant>", `<ant>${year}</ant>`);

test("5: tiers are within ±5, unknown, far", () => {
  assert.deepEqual([1964, 1966, 1961, 1959, undefined, 1975].map((y) => yearTier({ yearBuilt: 1964 }, y)), [0, 0, 0, 0, 1, 2]);
});

test("5: exact-year parcel is examined first even when farthest and others have certificates; coverage is explicit", async () => {
  const near = Array.from({ length: 10 }, (_, i) => `20000${String(i).padStart(2, "0")}DF3820A`);
  const exact = "3000000DF3830A";
  install({
    bu: gml(...near.map((ref, i) => feature(ref, north(10 + i * 5), 2.1, 1966)), feature(exact, north(140), 2.1, 1964)),
    icaen: near.map((ref, i) => cert(ref, String(i + 1), "200.00", "40.00", { latitud: String(north(10 + i * 5)) })),
  });
  const r = await findListing({ lat: 41.4, lon: 2.1, yearBuilt: 1964, floor: "7", areaM2: 98 }, 20, 5, new Budget(8));
  const detailed = world.calls.filter((u) => u.includes("Consulta_DNPRC"));
  assert.match(detailed[0], new RegExp(exact));
  const cov = (r as unknown as { coverage: Record<string, unknown> }).coverage;
  assert.equal(cov.totalInRadius, 11);
  assert.equal(cov.filtered, 11);
  assert.equal(cov.examined, detailed.length);
  assert.equal(cov.unexamined, 11 - detailed.length);
  assert.equal(cov.partial, true);
  assert.ok(r.warnings.some((w) => new RegExp(`Partial coverage: examined ${detailed.length} of 11`).test(w)));
  assert.match(r.scoringNote, /PARTIAL/);
});

test("5: full coverage is reported as complete, with no partial warning", async () => {
  install({ bu: gml(feature(A, north(20), 2.1, 1964)), dnprc: { [A]: built(1964, dnprc(A, "HUELVA", "1", flats(98))) } });
  const r = await findListing({ lat: 41.4, lon: 2.1, yearBuilt: 1964, floor: "7", areaM2: 98 }, 10);
  assert.deepEqual((r as unknown as { coverage: unknown }).coverage, { totalInRadius: 1, filtered: 1, examined: 1, unexamined: 0, partial: false, excluded: 0, remaining: 0, complete: true });
  assert.ok(!r.warnings.some((w) => /Partial coverage/.test(w)));
});

test("5: optional view / place checks do not take slots from the parcel examination; HUT still reported", async () => {
  const refs = Array.from({ length: 60 }, (_, i) => `40000${String(i).padStart(2, "0")}DF3840A`);
  const world5 = () => install({ bu: gml(...refs.map((ref, i) => feature(ref, north(10 + i), 2.1, 1964))), dnprc: Object.fromEntries(refs.map((ref, i) => [ref, built(1964, dnprc(ref, "HUELVA", String(i + 1), flats(98)))])) });
  world5();
  const plain = await findListing({ lat: 41.4, lon: 2.1, yearBuilt: 1964 }, 10);
  world5();
  const extras = await findListing({ lat: 41.4, lon: 2.1, yearBuilt: 1964, orientation: "south", description: "cerca del Mercat del Clot" }, 10);
  const examined = (r: unknown) => (r as { parcelsExamined: number }).parcelsExamined;
  assert.equal(examined(plain), 38);
  assert.equal(examined(extras), 37); // one geocoder request locates the market to narrow the circle before parcel selection
  assert.equal(plain.enrichment.touristFlats, "checked");
  assert.ok(extras.subrequestsUsed <= 45);
  assert.ok(callsTo("geoserveis.icgc.cat") <= 6);
});

test("5: exact year + floor + flat size beats an off-year building, despite a certificate for another flat", async () => {
  const facts: ListingFacts = { lat: 41.4, lon: 2.1, areaM2: 98, usableM2: 91, floor: "7", yearBuilt: 1964, energyLetter: "G", energyKwhM2: 501, co2KgM2: 76 }; // not 500/75: that pair is now ignored as a placeholder
  install({
    bu: gml(feature(A, north(20), 2.1, 1966), feature(B, north(60), 2.1, 1964), feature(C, north(90), 2.1, 1964)),
    icaen: [
      cert(A, "619", "150.00", "30.00", { pis: "7", metres_cadastre: "91", any_construccio: "1966", latitud: String(north(20)) }),
      cert(B, "568", "150.00", "30.00", { pis: "3", metres_cadastre: "91", any_construccio: "1964", latitud: String(north(60)) }),
      cert(B, "568", "176.00", "35.00", { pis: "7", metres_cadastre: "68", any_construccio: "1964", latitud: String(north(60)) }),
    ],
    dnprc: { [A]: built(1966, dnprc(A, "VALENCIA", "619", flats(103))), [B]: built(1964, dnprc(B, "VALENCIA", "568", flats(99))), [C]: built(1964, dnprc(C, "VALENCIA", "570", flats(99))) },
  });
  const r = await findListing(facts, 10);
  assert.equal(r.candidates[0].number, "568");
  assert.ok(r.candidates[0].reasons!.some((x) => /other flats: their floor \/ letter differences are not counted/.test(x)));
  assert.ok(!r.candidates[0].evidence!.some((e) => /^(floor|letter) miss/.test(e.signal)));
  // a building with no certificate at all gets the same structural credit
  assert.ok(by(r.candidates, "570").reasons!.some((x) => /exact year 1964 \+ floor 7 \+ flat size all match/.test(x)));
  // …and a building two years off is no longer shut out of it (agencies misstate the year by 2–5 years): it gets the graded bonus
  assert.ok(by(r.candidates, "619").reasons!.some((x) => /year 1966 \(listing says 1964, ±2\) \+ floor 7 \+ flat size/.test(x)));
});

// ---------- 6. transient 5xx ----------
/** Every URL fails `fails` times with `status`, then returns `body`. */
function flaky(status: number, fails: number, body: string) {
  clearMemoryCache();
  const seen = { n: 0 };
  globalThis.fetch = (async () => (++seen.n <= fails ? new Response("origin error", { status }) : new Response(body))) as typeof fetch;
  return seen;
}
const oneUnit = dnprc(A, "HUELVA", "67", flatsTo(3, 100));

for (const status of [520, 502, 503, 504]) {
  test(`6: Consulta_DNPRC / year cross-check survive two HTTP ${status}s, each attempt charged`, async () => {
    const seen = flaky(status, 2, oneUnit);
    const budget = new Budget(10);
    assert.equal(await cadastreYear(A, budget), 1965);
    assert.equal(seen.n, 3);
    assert.equal(budget.used, 3);
  });
}

test("6: coordinate lookups and the address WFS retry too", async () => {
  let seen = flaky(520, 1, "<a/>");
  await coordsFromRef(A);
  assert.equal(seen.n, 2);
  seen = flaky(520, 1, "<a/>");
  await parcelFromCoords(41.4, 2.1);
  assert.equal(seen.n, 2);
  seen = flaky(520, 1, "<a/>");
  await fetchAddresses({ south: 41.401, west: 2.101, north: 41.402, east: 2.102 }, new Budget(10));
  assert.equal(seen.n, 2);
});

test("6: back-off is exponential (250 ms, 500 ms) and three failures still surface the error", async () => {
  const seen = flaky(520, 99, "");
  const t0 = Date.now();
  await assert.rejects(() => queryRef(A, new Budget(10)), /HTTP 520/);
  assert.equal(seen.n, 3);
  assert.ok(Date.now() - t0 >= 700);
  const once = flaky(404, 99, "");
  await assert.rejects(() => getText("https://example.org/x"), /HTTP 404/);
  assert.equal(once.n, 1);
});

test("6: street search keeps the Cadastre year when the single-parcel cross-check hits a 520", async () => {
  install({ icaen: [cert(A, "67", "145.00", "30.00", { any_construccio: "1990" })], dnprc: { [A]: oneUnit } });
  const inner = globalThis.fetch;
  let failed = false;
  globalThis.fetch = (async (u: string | URL | Request) => {
    if (String(u).includes("Consulta_DNPRC") && !failed) { failed = true; return new Response("x", { status: 520 }); }
    return inner(u);
  }) as typeof fetch;
  const r = await findListing({ street: "Carrer de Huelva", postalCode: "08020", yearBuilt: 1965 }, 10);
  assert.ok(failed);
  assert.equal(r.candidates[0].cadastreYear, 1965);
  assert.ok(!r.warnings.some((w) => /cross-check failed/.test(w)));
});

// ---------- 7. screen_building transit ----------
const stops = { v: 1, p: [
  ["Glòries", "metro", north(100), 2.1, "Far exit"], ["Glòries", "metro", north(60), 2.1, "Near exit"], ["GLÒRIES", "tram", north(300), 2.1], ["Glòries (Glòries (mar))", "metro", north(70), 2.1],
  ["Park", "landmark", north(10), 2.1], ["Far away", "metro", north(2000), 2.1],
  ...Array.from({ length: 10 }, (_, i) => [`S${i}`, "metro", north(400 + i * 10), 2.1]),
] };

test("7: nearestStops — closest exit per stop, no landmarks, within 800 m, at most 8", () => {
  setTransitData(stops);
  const s = nearestStops(41.4, 2.1);
  assert.equal(s.length, 8);
  assert.deepEqual(s[0], { name: "Glòries", type: "metro", exit: "Near exit", distanceM: 60, walkMinutes: 1 });
  assert.equal(s[1].type, "tram"); // the bracketed platform entry merged into the metro station
  assert.ok(!s.some((x) => x.name === "Park" || x.name === "Far away"));
});

function screenStub() {
  clearMemoryCache();
  const calls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    if (url.includes("geocodificador")) return new Response(JSON.stringify({ features: [{ properties: { etiqueta: "Carrer de Nicaragua 106, Barcelona" }, geometry: { coordinates: [2.1, 41.4] } }] }));
    if (url.includes("transparenciacatalunya")) return new Response("[]");
    return new Response("<a/>");
  }) as typeof fetch;
  return calls;
}

test("7: screen_building lists transit with no extra request; layers:false omits it", async () => {
  let calls = screenStub();
  const without = await screen("Carrer de Nicaragua 106, Barcelona", { unitDetail: false });
  assert.equal(without.transit!.available, false);
  const baseline = calls.length;
  setTransitData(stops);
  calls = screenStub();
  const r = await screen("Carrer de Nicaragua 106, Barcelona", { unitDetail: false });
  assert.equal(r.transit!.available, true);
  assert.equal(r.transit!.stops![0].name, "Glòries");
  assert.ok(calls.length <= baseline);
  assert.ok(!calls.some((u) => /transit/.test(u)));
  calls = screenStub();
  assert.equal((await screen("Carrer de Nicaragua 106, Barcelona", { unitDetail: false, layers: false })).transit, undefined);
});
