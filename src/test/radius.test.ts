// Radius mode of find_listing_building, all network stubbed (globalThis.fetch).
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Budget, BudgetExceededError, getText, SUBREQUEST_CAP } from "../http.js";
import { distanceM, tileBBox, bboxAround } from "../geo.js";
import { parseBuildingsGml } from "../cadastre.js";
import { findListing, confidenceFor, scoreCert, numberAllowed, ListingFacts, CandidateBuilding } from "../findListing.js";
import { analyseParcel, roughParcel, MAX_PARCEL_DETAIL } from "../listingRadius.js";
import { buildServer } from "../mcp.js";

// ---------- fixtures ----------
let rowSeq = 0;
interface Row { [k: string]: string }
const icaenRow = (o: { lat: number; lon: number; [k: string]: string | number }): Row => ({
  num_cas: "N" + String(++rowSeq).padStart(5, "0"),
  adre_a: "Carrer de HUELVA", numero: "70", pis: "3", porta: "1", codi_postal: "08020", poblacio: "Barcelona",
  referencia_cadastral: "1111111DF3811A0001AA", any_construccio: "1965", metres_cadastre: "98",
  us_edifici: "Habitatge individual en bloc d'habitatges", qualificaci_de_consum_d: "E",
  energia_prim_ria_no_renovable: "145.00", emissions_de_co2: "30.00",
  ...(Object.fromEntries(Object.entries(o).filter(([k]) => k !== "lat" && k !== "lon").map(([k, v]) => [k, String(v)])) as Row),
  latitud: String(o.lat), longitud: String(o.lon),
});

const feature = (ref: string, lat: number, lon: number, year: number, dwellings = 24, use = "1_residential") =>
  `<gml:featureMember><bu-ext2d:Building gml:id="ES.SDGC.BU.${ref}"><gml:boundedBy><gml:Envelope srsName="urn:ogc:def:crs:EPSG::4326">` +
  `<gml:lowerCorner>${lat - 0.0001} ${lon - 0.0001}</gml:lowerCorner><gml:upperCorner>${lat + 0.0001} ${lon + 0.0001}</gml:upperCorner></gml:Envelope></gml:boundedBy>` +
  `<bu-core2d:dateOfConstruction><bu-core2d:DateOfEvent><bu-core2d:beginning>${year}-01-01T00:00:00</bu-core2d:beginning><bu-core2d:end>${year}-01-01T00:00:00</bu-core2d:end></bu-core2d:DateOfEvent></bu-core2d:dateOfConstruction>` +
  `<bu-ext2d:currentUse>${use}</bu-ext2d:currentUse><bu-ext2d:numberOfBuildingUnits>${dwellings + 10}</bu-ext2d:numberOfBuildingUnits><bu-ext2d:numberOfDwellings>${dwellings}</bu-ext2d:numberOfDwellings>` +
  `<bu-ext2d:numberOfFloorsAboveGround xsi:nil="true" nilReason="other:unpopulated"></bu-ext2d:numberOfFloorsAboveGround>` +
  `<bu-ext2d:officialArea><bu-ext2d:OfficialArea><bu-ext2d:officialAreaReference>grossFloorArea</bu-ext2d:officialAreaReference><bu-ext2d:value uom="m2">${dwellings * 110}</bu-ext2d:value></bu-ext2d:OfficialArea></bu-ext2d:officialArea>` +
  `</bu-ext2d:Building></gml:featureMember>`;
const gml = (...f: string[]) => `<?xml version="1.0"?><gml:FeatureCollection>${f.join("")}</gml:FeatureCollection>`;

interface U { floor: string; m2: number; use?: string; door?: string; year?: number }
const dnprc = (ref: string, street: string, portal: string, units: U[]) =>
  `<?xml version="1.0"?><consulta_dnp xmlns="http://www.catastro.meh.es/"><control><cudnp>${units.length}</cudnp></control><lrcdnp>` +
  units
    .map(
      (u, i) =>
        `<rcdnp><rc><pc1>${ref.slice(0, 7)}</pc1><pc2>${ref.slice(7, 14)}</pc2><car>${String(i + 1).padStart(4, "0")}</car><cc1>X</cc1><cc2>Y</cc2></rc>` +
        `<dt><locs><lous><lourb><dir><tv>CL</tv><nv>${street}</nv><pnp>${portal}</pnp></dir><loint><pt>${u.floor}</pt><pu>${u.door ?? "01"}</pu></loint></lourb></lous></locs></dt>` +
        `<debi><luso>${u.use ?? "Residencial"}</luso><sfc>${u.m2}</sfc><ant>${u.year ?? 1965}</ant></debi></rcdnp>`,
    )
    .join("") +
  `</lrcdnp></consulta_dnp>`;
const flatsTo = (top: number, m2: number): U[] => [
  { floor: "-1", m2: 30, use: "Almacen-Estacionamiento.Uso Residencial" },
  { floor: "BJ", m2: 120, use: "Comercial" },
  ...Array.from({ length: top }, (_, i) => ({ floor: String(i + 1).padStart(2, "0"), m2 })),
];

interface World { icaen: Row[]; bu: string; dnprc: Record<string, string>; calls: string[]; icaenUrls: string[] }
let world: World;
const realFetch = globalThis.fetch;
function install(w: Partial<World>) {
  world = { icaen: [], bu: gml(), dnprc: {}, calls: [], icaenUrls: [], ...w };
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    world.calls.push(url);
    const ok = (body: string) => new Response(body, { status: 200 });
    if (url.includes("analisi.transparenciacatalunya.cat")) { world.icaenUrls.push(decodeURIComponent(url.replace(/\+/g, " "))); return ok(JSON.stringify(world.icaen)); }
    if (url.includes("wfsBU.aspx")) return ok(world.bu);
    if (url.includes("Consulta_DNPRC")) {
      const ref = new URL(url).searchParams.get("RefCat")!;
      return ok(world.dnprc[ref] ?? `<consulta_dnp xmlns="http://www.catastro.meh.es/"><control><cudnp>0</cudnp></control></consulta_dnp>`);
    }
    return new Response("unexpected " + url, { status: 500 });
  }) as typeof fetch;
}
afterEach(() => { globalThis.fetch = realFetch; });

// Each test uses its own pin so the in-memory WFS cache never leaks between tests.
const PIN = (n: number) => ({ lat: 41.4 + n * 0.01, lon: 2.1 + n * 0.01 });
const near = (p: { lat: number; lon: number }, dMetresNorth: number) => ({ lat: p.lat + dMetresNorth / 111_320, lon: p.lon });

// ---------- budget ----------
test("Budget counts every attempt, throws at the cap and never goes over", async () => {
  const b = new Budget(3);
  b.take(); b.take(); b.take();
  assert.throws(() => b.take(), BudgetExceededError);
  assert.equal(b.used, 3);
  assert.equal(b.refused, 1);
  assert.equal(b.remaining, 0);
  assert.equal(SUBREQUEST_CAP, 45);
});

test("getText charges retries to the budget and stops when it is exhausted", async () => {
  let n = 0;
  globalThis.fetch = (async () => { n++; return new Response("boom", { status: 503 }); }) as typeof fetch;
  const b = new Budget(2);
  await assert.rejects(() => getText("https://example.org/x", 1000, b));
  assert.equal(n, 2); // 3 attempts would have been made without the budget
  assert.equal(b.used, 2);
});

// ---------- geometry / parsing ----------
test("distance, bbox and tiling helpers", () => {
  const p = PIN(0);
  assert.ok(Math.abs(distanceM(p.lat, p.lon, p.lat + 0.001, p.lon) - 111.32) < 0.5);
  const box = bboxAround(p.lat, p.lon, 300);
  assert.equal(tileBBox(box, 2, { ...p, radiusM: 300 }).length, 4);
  assert.equal(tileBBox(box, 1).length, 1);
  // corner tiles of a 3x3 grid cannot touch a small circle
  assert.equal(tileBBox(bboxAround(p.lat, p.lon, 300), 3, { ...p, radiusM: 120 }).length, 5);
});

test("parseBuildingsGml reads year, dwellings, area, use and envelope", () => {
  const out = parseBuildingsGml(gml(feature("1749707DF3814H", 41.411, 2.1829, 1880, 6), feature("2222222DF3822B", 41.412, 2.183, 1965, 30, "4_2_retail")));
  assert.equal(out.length, 2);
  assert.equal(out[0].parcelRef, "1749707DF3814H");
  assert.equal(out[0].year, 1880);
  assert.equal(out[0].dwellings, 6);
  assert.equal(out[0].grossAreaM2, 660);
  assert.equal(out[0].use, "1_residential");
  assert.ok(Math.abs(out[0].lat! - 41.411) < 1e-9);
  assert.equal(out[1].use, "4_2_retail");
});

// ---------- radius lookup (ICAEN) ----------
test("radius lookup: bbox query on numeric latitud/longitud, exact circle filter, scoring, distanceM", async () => {
  const p = PIN(1);
  const inside = near(p, 60);
  const outside = near(p, 400);
  install({
    icaen: [
      icaenRow({ lat: inside.lat, lon: inside.lon, referencia_cadastral: "1111111DF3811A0001AA", numero: "70", energia_prim_ria_no_renovable: "145.00", emissions_de_co2: "30.00" }),
      icaenRow({ lat: outside.lat, lon: outside.lon, referencia_cadastral: "9999999DF3811A0001AA", numero: "99" }), // in the bbox corner? no: 400 m > 150 m
    ],
    bu: gml(),
  });
  const r = await findListing({ lat: p.lat, lon: p.lon, areaM2: 106, floor: "3", yearBuilt: 1965, energyKwhM2: 145, co2KgM2: 30 }, 10);
  assert.equal(r.mode, "radius");
  const url = world.icaenUrls[0];
  assert.match(url, /latitud between [\d.]+ and [\d.]+ and longitud between/);
  assert.doesNotMatch(url, /within_circle|within_box/);
  assert.doesNotMatch(url, /upper\(adre_a\)/); // no street filter in pin-only mode
  assert.equal((r as { certificatesInRadius: number }).certificatesInRadius, 1);
  assert.equal(r.candidates.length, 1);
  const c = r.candidates[0];
  assert.equal(c.number, "70");
  assert.equal(c.parcelRef, "1111111DF3811A");
  assert.ok(Math.abs(c.distanceM! - 60) <= 1);
  assert.match(c.facadePhoto!, /ReferenciaCatastral=1111111DF3811A$/);
  assert.match(c.cadastreLink!, /rc1=1111111&rc2=DF3811A/);
  assert.equal(c.confidence, "high");
  assert.ok(c.reasons!.some((x) => /kWh/.test(x)) && c.reasons!.some((x) => /CO₂/.test(x)));
});

test("radius is capped at 300 m with a warning and defaults to 150 m", async () => {
  const p = PIN(2);
  install({});
  const a = await findListing({ lat: p.lat, lon: p.lon }, 5);
  assert.equal((a as { radiusM: number }).radiusM, 150);
  const q = PIN(3);
  const b = await findListing({ lat: q.lat, lon: q.lon, radiusM: 900 }, 5);
  assert.equal((b as { radiusM: number }).radiusM, 300);
  assert.ok(b.warnings.some((w) => /capped at 300/.test(w)));
  // 150 m -> one tile (first call), 300 m -> 2x2 tiles (second call)
  assert.equal(world.calls.filter((u) => u.includes("wfsBU")).length, 1 + 4);
});

test("needs street or lat+lon; lat without lon is rejected", async () => {
  install({});
  await assert.rejects(() => findListing({}, 5), /street, lat \+ lon/);
  await assert.rejects(() => findListing({ lat: 41.4 }, 5), /together/);
});

// ---------- parcel fallback ----------
test("parcel fallback: a building with no certificate is found from Cadastre year + floor + flat size", async () => {
  const p = PIN(4);
  const a = near(p, 40), b = near(p, 90), c = near(p, 120), d = near(p, 130);
  install({
    icaen: [], // nobody registered a certificate
    bu: gml(
      feature("4000001DF3840A", a.lat, a.lon, 1965, 24), // right
      feature("4000002DF3840A", b.lat, b.lon, 1999, 24), // wrong year -> rough-filtered, never fetched
      feature("4000003DF3840A", c.lat, c.lon, 1965, 3), // 3 dwellings cannot reach floor 7
      feature("4000004DF3840A", d.lat, d.lon, 1964, 20, "4_1_office"), // not residential
    ),
    dnprc: { "4000001DF3840A": dnprc("4000001DF3840A", "HUELVA", "72", flatsTo(5, 104)) },
  });
  const r = await findListing({ lat: p.lat, lon: p.lon, areaM2: 106, floor: "3", yearBuilt: 1965 }, 10);
  const rr = r as { parcelsInRadius: number; parcelsRoughFiltered: number; parcelsExamined: number };
  assert.equal(rr.parcelsInRadius, 3); // office parcel skipped
  assert.equal(rr.parcelsRoughFiltered, 1); // 1999 parcel dropped on year (floor 3 needs ≥2 dwellings: 3-dwelling one kept)
  const top = r.candidates[0];
  assert.equal(top.parcelRef, "4000001DF3840A");
  assert.equal(top.source, "cadastre");
  assert.equal(top.number, "72");
  assert.equal(top.address, "CL HUELVA 72");
  assert.equal(top.confidence, "medium"); // year exact + floor 3 exists + flat sizes fit
  assert.ok(top.reasons!.some((x) => /Cadastre year 1965/.test(x)));
  assert.ok(top.reasons!.some((x) => /floor 3 exists/.test(x)));
  assert.ok(top.reasons!.some((x) => /fit 106 m²/.test(x)));
  assert.deepEqual(top.cadastre!.residentialFloors, ["1", "2", "3", "4", "5"]); // parking (-1) and shop (BJ) excluded
  assert.equal(top.cadastre!.nonFlatUnitsExcluded, 2);
  assert.ok(Math.abs(top.distanceM! - 40) <= 1);
  assert.ok(!world.calls.some((u) => u.includes("RefCat=4000002DF3840A"))); // filtered before any per-parcel call
});

test("parcel fallback: claimed floor that does not exist, or wrong flat size, scores low", async () => {
  const p = PIN(5);
  const a = near(p, 30), b = near(p, 70);
  install({
    bu: gml(feature("5000001DF3850A", a.lat, a.lon, 1965, 24), feature("5000002DF3850A", b.lat, b.lon, 1965, 24)),
    dnprc: {
      "5000001DF3850A": dnprc("5000001DF3850A", "HUELVA", "10", flatsTo(5, 104)), // tops out at floor 5
      "5000002DF3850A": dnprc("5000002DF3850A", "HUELVA", "12", flatsTo(9, 55)), // floor 7 exists but flats are 55 m²
    },
  });
  const r = await findListing({ lat: p.lat, lon: p.lon, areaM2: 106, floor: "7", yearBuilt: 1965 }, 10);
  const byRef: Record<string, CandidateBuilding> = Object.fromEntries(r.candidates.map((c) => [c.parcelRef!, c]));
  assert.equal(byRef["5000001DF3850A"].cadastre!.claimedFloorExists, "no");
  assert.ok(byRef["5000001DF3850A"].reasons!.some((x) => /no floor 7/.test(x)));
  assert.equal(byRef["5000001DF3850A"].confidence, "low");
  assert.equal(byRef["5000002DF3850A"].cadastre!.claimedFloorExists, "yes");
  assert.equal(byRef["5000002DF3850A"].confidence, "low"); // flat size does not fit
  assert.ok(byRef["5000002DF3850A"].bestScore > byRef["5000001DF3850A"].bestScore);
});

test("dedupe by 14-char parcel ref merges ICAEN certificate and Cadastre reasons into one candidate", async () => {
  const p = PIN(6);
  const a = near(p, 50);
  const ref = "6000001DF3860A";
  install({
    icaen: [
      icaenRow({ lat: a.lat, lon: a.lon, referencia_cadastral: ref + "0007ZZ", numero: "5", pis: "03", energia_prim_ria_no_renovable: "145.00", emissions_de_co2: "29.99", any_construccio: "2020" }),
      icaenRow({ lat: a.lat, lon: a.lon, referencia_cadastral: ref + "0008ZZ", numero: "5", pis: "02", energia_prim_ria_no_renovable: "301.00", emissions_de_co2: "60.00" }),
    ],
    bu: gml(feature(ref, a.lat, a.lon, 1965, 20)),
    dnprc: { [ref]: dnprc(ref, "HUELVA", "5", flatsTo(6, 104)) },
  });
  const r = await findListing({ lat: p.lat, lon: p.lon, areaM2: 106, floor: "3", yearBuilt: 1965, energyKwhM2: 145, co2KgM2: 30 }, 10);
  assert.equal(r.candidates.filter((c) => c.parcelRef === ref).length, 1);
  const c = r.candidates[0];
  assert.equal(c.source, "icaen+cadastre");
  assert.equal(c.confidence, "high");
  assert.ok(c.reasons!.some((x) => /kWh/.test(x)));
  assert.ok(c.reasons!.some((x) => /Cadastre: floor 3 exists/.test(x)));
  assert.ok(c.reasons!.some((x) => /Cadastre year 1965/.test(x))); // ICAEN says 2020, Cadastre wins
  assert.deepEqual(c.yearFlags, ["ICAEN says 2020, Cadastre says 1965"]);
  assert.equal(c.matches.length, 2);
  assert.equal(new Set(c.reasons).size, c.reasons!.length); // no duplicated reasons
});

// ---------- subrequest budget ----------
test("subrequest budget: dense area stays far below 50, counter equals real fetches, only top parcels are detailed", async () => {
  const p = PIN(7);
  const feats: string[] = [];
  const dn: Record<string, string> = {};
  for (let i = 0; i < 80; i++) {
    const ref = `70${String(i).padStart(5, "0")}DF3870A`;
    const q = near(p, 10 + i);
    feats.push(feature(ref, q.lat, q.lon, 1965, 24));
    dn[ref] = dnprc(ref, "HUELVA", String(i + 1), flatsTo(6, 100));
  }
  install({ bu: gml(...feats), dnprc: dn, icaen: [icaenRow({ lat: p.lat, lon: p.lon })] });
  const r = await findListing({ lat: p.lat, lon: p.lon, radiusM: 300, areaM2: 106, floor: "3", yearBuilt: 1965 }, 10);
  const rr = r as unknown as { parcelsInRadius: number; parcelsExamined: number };
  assert.equal(r.subrequestsUsed, world.calls.length);
  assert.ok(r.subrequestsUsed <= SUBREQUEST_CAP, `used ${r.subrequestsUsed}`);
  assert.ok(r.subrequestsUsed <= 1 + 4 + MAX_PARCEL_DETAIL + 0, "ICAEN + 4 tiles + ≤30 parcel lists");
  assert.equal(r.subrequestBudget, 45);
  assert.equal(rr.parcelsInRadius, 80);
  assert.ok(rr.parcelsExamined <= MAX_PARCEL_DETAIL);
  assert.ok(r.warnings.some((w) => /not examined individually/.test(w)));
});

test("subrequest budget: small cap degrades gracefully with a note and never exceeds the cap", async () => {
  const p = PIN(8);
  const feats: string[] = [];
  const dn: Record<string, string> = {};
  for (let i = 0; i < 20; i++) {
    const ref = `80${String(i).padStart(5, "0")}DF3880A`;
    const q = near(p, 10 + i * 3);
    feats.push(feature(ref, q.lat, q.lon, 1965, 24));
    dn[ref] = dnprc(ref, "HUELVA", String(i + 1), flatsTo(6, 106));
  }
  install({ bu: gml(...feats), dnprc: dn });
  const budget = new Budget(6);
  const r = await findListing({ lat: p.lat, lon: p.lon, radiusM: 100, areaM2: 106, floor: "3", yearBuilt: 1965 }, 10, 5, budget);
  assert.ok(budget.used <= 6);
  assert.equal(world.calls.length, budget.used);
  assert.equal(r.subrequestsUsed, budget.used);
  assert.ok(r.warnings.some((w) => /budget/.test(w)), r.warnings.join("|"));
  assert.ok(r.candidates.length > 0); // still returns what it could rank
});

test("subrequest budget: a zero budget returns warnings instead of throwing", async () => {
  const p = PIN(9);
  install({});
  const r = await findListing({ lat: p.lat, lon: p.lon }, 5, 5, new Budget(0));
  assert.equal(r.subrequestsUsed, 0);
  assert.equal(world.calls.length, 0);
  assert.ok(r.warnings.some((w) => /budget/.test(w)));
  assert.deepEqual(r.candidates, []);
});

test("rare fallback: top candidates without unit data get capped per-unit reads within budget", async () => {
  const p = PIN(10);
  const a = near(p, 30);
  const ref = "9100001DF3910A";
  // list WITHOUT <debi>: floors only
  const bare = `<consulta_dnp xmlns="http://www.catastro.meh.es/"><control><cudnp>3</cudnp></control><lrcdnp>` +
    ["01", "02", "03"].map((fl, i) => `<rcdnp><rc><pc1>9100001</pc1><pc2>DF3910A</pc2><car>000${i + 1}</car><cc1>A</cc1><cc2>B</cc2></rc><dt><locs><lous><lourb><dir><tv>CL</tv><nv>HUELVA</nv><pnp>8</pnp></dir><loint><pt>${fl}</pt><pu>01</pu></loint></lourb></lous></locs></dt></rcdnp>`).join("") + `</lrcdnp></consulta_dnp>`;
  const unit = (n: number) => `<consulta_dnp xmlns="http://www.catastro.meh.es/"><control><cudnp>1</cudnp></control><bico><bi><idbi><rc><pc1>9100001</pc1><pc2>DF3910A</pc2><car>000${n}</car><cc1>A</cc1><cc2>B</cc2></rc></idbi><dt><locs><lous><lourb><loint><pt>0${n}</pt><pu>01</pu></loint></lourb></lous></locs></dt><ldt>CL HUELVA 8</ldt><debi><luso>Residencial</luso><sfc>104</sfc><ant>1965</ant></debi></bi></bico></consulta_dnp>`;
  install({ bu: gml(feature(ref, a.lat, a.lon, 1965, 12)), dnprc: { [ref]: bare } });
  const base = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const u = String(input);
    const m = /RefCat=(\w{20})/.exec(u);
    if (m) { world.calls.push(u); return new Response(unit(Number(m[1].slice(14, 18)))); }
    return base(input);
  }) as typeof fetch;
  // enrich:false = the core pipeline only (open-data enrichment spends its own, separately tested requests)
  const r = await findListing({ lat: p.lat, lon: p.lon, areaM2: 106, floor: "3", yearBuilt: 1965 }, 5, 5, undefined, { enrich: false });
  assert.equal(r.candidates[0].cadastre!.claimedFloorExists, "yes");
  assert.ok(r.subrequestsUsed <= 1 + 1 + 1 + 3); // ICAEN, tile, parcel list, ≤3 units
});

// ---------- confidence ----------
const f0: ListingFacts = { areaM2: 106, floor: "3", yearBuilt: 1965, energyKwhM2: 145, co2KgM2: 30 };
test("confidence: kWh + CO₂ together on one certificate is HIGH", () => {
  assert.equal(confidenceFor({ kwh: "exact", co2: "exact" }, undefined, f0).confidence, "high");
  // updated: a ±2% pair is only HIGH when unique in the search scope (applyRarity); on its own it is MEDIUM
  assert.equal(confidenceFor({ kwh: "close", co2: "close", floor: "miss", area: "miss" }, undefined, f0).confidence, "medium");
  assert.equal(confidenceFor({ kwh: "exact", co2: "miss" }, undefined, f0).confidence, "low");
});
test("confidence: exact kWh + area + floor is HIGH; ±2% kWh alone is MEDIUM at best", () => {
  assert.equal(confidenceFor({ kwh: "exact", area: "fits", floor: "match" }, undefined, f0).confidence, "high");
  assert.equal(confidenceFor({ kwh: "close", area: "fits", floor: "match" }, undefined, f0).confidence, "medium");
  assert.equal(confidenceFor({ kwh: "exact" }, undefined, f0).confidence, "low");
  assert.equal(confidenceFor({ kwh: "exact", year: "exact" }, undefined, f0).confidence, "medium");
});
test("confidence: HIGH is downgraded when the Cadastre says the floor does not exist", () => {
  assert.equal(confidenceFor({ kwh: "exact", co2: "exact" }, { floorExists: "no" }, f0).confidence, "medium");
});
test("confidence: a single energy match is LOW (not MEDIUM) when the Cadastre says the floor does not exist", () => {
  assert.equal(confidenceFor({ kwh: "close", area: "fits" }, { floorExists: "yes" }, f0).confidence, "medium");
  assert.equal(confidenceFor({ kwh: "close", area: "fits" }, { floorExists: "no" }, f0).confidence, "low");
});
test("confidence: no energy figure in the listing -> area + floor + year needed for MEDIUM", () => {
  const f: ListingFacts = { areaM2: 106, floor: "3", yearBuilt: 1965 };
  assert.equal(confidenceFor({ area: "fits", floor: "match", year: "exact" }, undefined, f).confidence, "medium");
  assert.equal(confidenceFor({ area: "fits", floor: "match" }, undefined, f).confidence, "low");
  assert.equal(confidenceFor({ area: "fits", floor: "match", year: "miss" }, undefined, f).confidence, "low");
});
test("confidence: parcel-only needs year ±3 AND floor exists AND flat size fits for MEDIUM", () => {
  assert.equal(confidenceFor(undefined, { year: "exact", floorExists: "yes", m2OnFloor: "fits" }, f0).confidence, "medium");
  assert.equal(confidenceFor(undefined, { year: "close", floorExists: "yes", m2OnFloor: "fits" }, f0).confidence, "medium");
  assert.equal(confidenceFor(undefined, { year: "exact", floorExists: "yes", m2OnFloor: "close" }, f0).confidence, "low");
  assert.equal(confidenceFor(undefined, { year: "exact", floorExists: "unknown", m2OnFloor: "fits" }, f0).confidence, "low");
  assert.equal(confidenceFor(undefined, { year: "miss", floorExists: "yes", m2OnFloor: "fits" }, f0).confidence, "low");
});
test("scoreCert exposes the signals confidence is built from", () => {
  const s = scoreCert({ energyKwhM2: 145, co2KgM2: 29.5, areaM2: 100, floor: "03", yearBuilt: 1964, energyLetter: "E" }, { ...f0, energyLetter: "E" });
  assert.deepEqual(s.signals, { kwh: "exact", co2: "rounded", letter: "match", area: "fits", floor: "match", year: "close" });
});

// ---------- analyseParcel / roughParcel ----------
test("analyseParcel ignores parking, storage, shops and basement flats; ático counts as a floor above the top", () => {
  const units: { ref: string; floor: string; areaM2: number; use: string }[] = [
    { ref: "a", floor: "-1", areaM2: 12, use: "Almacen-Estacionamiento" },
    { ref: "b", floor: "-1", areaM2: 70, use: "Residencial" }, // basement flat
    { ref: "c", floor: "BJ", areaM2: 90, use: "Comercial" },
    { ref: "d", floor: "01", areaM2: 80, use: "Residencial" },
    { ref: "e", floor: "02", areaM2: 80, use: "Residencial" },
    { ref: "f", floor: "AT", areaM2: 60, use: "Residencial" },
  ];
  const a = analyseParcel(units, { floor: "3", areaM2: 85 });
  assert.deepEqual(a.floors, ["1", "2", "AT"]);
  assert.equal(a.excludedUnits, 3);
  assert.equal(a.topFloor, 3);
  assert.equal(a.floorExists, "unknown"); // floor 3 may be the ático
  assert.equal(analyseParcel(units, { floor: "6" }).floorExists, "no");
  assert.equal(analyseParcel(units, { floor: "2", areaM2: 85 }).m2OnFloor, "fits");
  assert.equal(analyseParcel(units, { floor: "2", areaM2: 85, areaType: "useful" }).m2OnFloor, "miss");
});
test("roughParcel drops on year > 5 apart or too few dwellings for the claimed floor", () => {
  const p = { parcelRef: "X", year: 1900, dwellings: 20 };
  assert.ok(roughParcel({ yearBuilt: 1965 }, p).drop);
  assert.ok(!roughParcel({ yearBuilt: 1900 }, p).drop);
  assert.ok(roughParcel({ floor: "8" }, { parcelRef: "X", dwellings: 4 }).drop);
  assert.ok(!roughParcel({ floor: "8" }, { parcelRef: "X" }).drop); // unknown dwellings: keep
});

// ---------- exclude_numbers / number_from / number_to ----------
test("numberAllowed: exclusion is exact (12 ≠ 12B), case/space tolerant; range applies to numeric part", () => {
  const f: ListingFacts = { excludeNumbers: ["12", " 14 b "], numberFrom: 10, numberTo: 20 };
  assert.equal(numberAllowed("12", f), false);
  assert.equal(numberAllowed("12B", f), true);
  assert.equal(numberAllowed("14B", f), false);
  assert.equal(numberAllowed("9", f), false);
  assert.equal(numberAllowed("21", f), false);
  assert.equal(numberAllowed("15", f), true);
  assert.equal(numberAllowed("?", { numberFrom: 1 }), false);
});

test("exclude_numbers: excluded ICAEN number is gone and its parcel does not come back as a parcel-only candidate", async () => {
  const p = PIN(11);
  const a = near(p, 30), b = near(p, 60), c = near(p, 90);
  install({
    icaen: [
      icaenRow({ lat: a.lat, lon: a.lon, referencia_cadastral: "1100001DF3911A0001AA", numero: "70" }),
      icaenRow({ lat: b.lat, lon: b.lon, referencia_cadastral: "1100002DF3911A0001AA", numero: "72" }),
    ],
    bu: gml(feature("1100001DF3911A", a.lat, a.lon, 1965), feature("1100002DF3911A", b.lat, b.lon, 1965), feature("1100003DF3911A", c.lat, c.lon, 1965)),
    dnprc: {
      "1100001DF3911A": dnprc("1100001DF3911A", "HUELVA", "70", flatsTo(5, 104)),
      "1100002DF3911A": dnprc("1100002DF3911A", "HUELVA", "72", flatsTo(5, 104)),
      "1100003DF3911A": dnprc("1100003DF3911A", "HUELVA", "74", flatsTo(5, 104)),
    },
  });
  const r = await findListing({ lat: p.lat, lon: p.lon, areaM2: 106, floor: "3", yearBuilt: 1965, excludeNumbers: ["70", 74] }, 10);
  assert.deepEqual(r.candidates.map((x) => x.number), ["72"]);
  assert.ok(!world.calls.some((u) => u.includes("RefCat=1100001DF3911A"))); // excluded via ICAEN number: no Cadastre call spent on it
  assert.ok(world.calls.some((u) => u.includes("RefCat=1100003DF3911A"))); // number only known after the Cadastre list
});

test("exclude_numbers also removes parcel-only candidates once the Cadastre reveals their number", async () => {
  const p = PIN(12);
  const a = near(p, 30), b = near(p, 60);
  install({
    bu: gml(feature("1200001DF3912A", a.lat, a.lon, 1965), feature("1200002DF3912A", b.lat, b.lon, 1965)),
    dnprc: {
      "1200001DF3912A": dnprc("1200001DF3912A", "HUELVA", "70", flatsTo(5, 104)),
      "1200002DF3912A": dnprc("1200002DF3912A", "HUELVA", "72", flatsTo(5, 104)),
    },
  });
  const r = await findListing({ lat: p.lat, lon: p.lon, areaM2: 106, floor: "3", yearBuilt: 1965, excludeNumbers: ["70"] }, 10);
  assert.deepEqual(r.candidates.map((x) => x.number), ["72"]);
});

test("number_from / number_to in radius mode filter ICAEN and Cadastre candidates alike", async () => {
  const p = PIN(13);
  const pts = [20, 40, 60, 80].map((d) => near(p, d));
  const nums = ["60", "70", "80", "90"];
  install({
    icaen: [icaenRow({ lat: pts[0].lat, lon: pts[0].lon, referencia_cadastral: "1300001DF3913A0001AA", numero: nums[0] }), icaenRow({ lat: pts[1].lat, lon: pts[1].lon, referencia_cadastral: "1300002DF3913A0001AA", numero: nums[1] })],
    bu: gml(...pts.map((q, i) => feature(`130000${i + 1}DF3913A`, q.lat, q.lon, 1965))),
    dnprc: Object.fromEntries(pts.map((_, i) => [`130000${i + 1}DF3913A`, dnprc(`130000${i + 1}DF3913A`, "HUELVA", nums[i], flatsTo(5, 104))])),
  });
  const r = await findListing({ lat: p.lat, lon: p.lon, areaM2: 106, floor: "3", yearBuilt: 1965, numberFrom: 70, numberTo: 80 }, 10);
  assert.deepEqual(r.candidates.map((x) => x.number).sort(), ["70", "80"]);
  assert.equal(r.candidates.find((x) => x.number === "70")!.source, "icaen+cadastre");
  assert.equal(r.candidates.find((x) => x.number === "80")!.source, "cadastre");
});

test("number_from / number_to in street mode (backwards compatible)", async () => {
  install({
    icaen: [
      icaenRow({ lat: 41.41, lon: 2.18, numero: "10", referencia_cadastral: "1400001DF3914A0001AA" }),
      icaenRow({ lat: 41.41, lon: 2.18, numero: "50", referencia_cadastral: "1400002DF3914A0001AA" }),
    ],
    dnprc: { "1400002DF3914A": dnprc("1400002DF3914A", "HUELVA", "50", flatsTo(5, 104)) },
  });
  const r = await findListing({ street: "Carrer de Huelva", municipality: "Barcelona", numberFrom: 40, numberTo: 60, excludeNumbers: ["12"] }, 10);
  assert.equal(r.mode, "street");
  assert.deepEqual(r.candidates.map((c) => c.number), ["50"]);
  assert.ok(r.subrequestsUsed >= 1 && r.subrequestsUsed === world.calls.length);
});

// ---------- street + radius ----------
test("street + radius: SQL filters street AND bbox; Cadastre parcels on other streets are dropped", async () => {
  const p = PIN(14);
  const a = near(p, 30), b = near(p, 60);
  install({
    icaen: [],
    bu: gml(feature("1500001DF3915A", a.lat, a.lon, 1965), feature("1500002DF3915A", b.lat, b.lon, 1965)),
    dnprc: {
      "1500001DF3915A": dnprc("1500001DF3915A", "HUELVA", "72", flatsTo(5, 104)),
      "1500002DF3915A": dnprc("1500002DF3915A", "MARINA", "11", flatsTo(5, 104)),
    },
  });
  const r = await findListing({ street: "Carrer de Huelva", lat: p.lat, lon: p.lon, areaM2: 106, floor: "3", yearBuilt: 1965 }, 10);
  assert.equal(r.mode, "street+radius");
  assert.match(world.icaenUrls[0], /latitud between/);
  assert.match(world.icaenUrls[0], /upper\(adre_a\) like '%H__LV_%'/);
  assert.doesNotMatch(world.icaenUrls[0], /upper\(poblacio\)/); // no municipality unless asked
  assert.deepEqual(r.candidates.map((c) => c.address), ["CL HUELVA 72"]);
});

test("street-only calls still work exactly as before (default municipality, Cadastre year cross-check, new fields added)", async () => {
  install({
    icaen: [icaenRow({ lat: 41.41, lon: 2.18, numero: "70", referencia_cadastral: "1600001DF3916A0001AA", any_construccio: "2024" })],
    dnprc: { "1600001DF3916A": dnprc("1600001DF3916A", "HUELVA", "70", flatsTo(5, 104)) },
  });
  const r = await findListing({ street: "Carrer de Huelva", areaM2: 106, floor: "3", yearBuilt: 1965, energyKwhM2: 145 }, 10, 5, undefined, { enrich: false });
  assert.match(world.icaenUrls[0], /upper\(poblacio\) like 'B_RC_L_N_'/);
  const top = r.candidates[0];
  assert.equal(top.number, "70");
  assert.equal(top.cadastreYear, 1965);
  assert.deepEqual(top.yearFlags, ["ICAEN says 2024, Cadastre says 1965"]);
  assert.ok(top.confidence);
  assert.equal(r.subrequestsUsed, 2); // 1 ICAEN page + 1 Cadastre parcel list (units come with the list)
});

// ---------- MCP tool ----------
test("MCP tool: schema accepts pin-only input, rejects missing street/pin and lone lat", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const server = buildServer();
  const client = new Client({ name: "t", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const tools = await client.listTools();
  const t = tools.tools.find((x) => x.name === "find_listing_building")!;
  const props = (t.inputSchema as { properties: Record<string, unknown>; required?: string[] }).properties;
  for (const k of ["lat", "lon", "radius_m", "exclude_numbers", "number_from", "number_to", "street"]) assert.ok(k in props, k);
  assert.ok(!((t.inputSchema as { required?: string[] }).required ?? []).includes("street"));
  const none = await client.callTool({ name: "find_listing_building", arguments: {} });
  assert.equal(none.isError, true);
  const lone = await client.callTool({ name: "find_listing_building", arguments: { lat: 41.4 } });
  assert.equal(lone.isError, true);
  const tooBig = await client.callTool({ name: "find_listing_building", arguments: { lat: 41.4, lon: 2.1, radius_m: 900 } });
  assert.equal(tooBig.isError, true); // zod: max 300
  const p = PIN(15);
  install({});
  const ok = await client.callTool({ name: "find_listing_building", arguments: { lat: p.lat, lon: p.lon, exclude_numbers: ["12", 14] } });
  assert.notEqual(ok.isError, true);
  const body = JSON.parse((ok.content as { text: string }[])[0].text);
  assert.equal(body.mode, "radius");
  assert.equal(body.radiusM, 150);
  assert.equal(typeof body.subrequestsUsed, "number");
  await client.close();
});
test("a whole-number listing figure within 1 of the certificate is \"rounded\", not \"exact\"", () => {
  const near = scoreCert({ energyKwhM2: 167.35, co2KgM2: 12.4 }, { energyKwhM2: 167, co2KgM2: 12 });
  assert.deepEqual([near.signals.kwh, near.signals.co2], ["rounded", "rounded"]);
  assert.equal(confidenceFor(near.signals, undefined, { energyKwhM2: 167, co2KgM2: 12 }).confidence, "medium");
  assert.equal(scoreCert({ energyKwhM2: 167.35 }, { energyKwhM2: 167.9 }).signals.kwh, "close", "a figure with decimals is not a rounded one");
  assert.equal(scoreCert({ energyKwhM2: 168.2 }, { energyKwhM2: 167 }).signals.kwh, "close");
});
