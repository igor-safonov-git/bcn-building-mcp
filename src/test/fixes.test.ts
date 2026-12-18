// Tests for the four live-testing fixes: tight/wide area matching + usable_m2, heritage zone overlay vs individual
// catalogue protection, screen_building with a parcelRef, WFS 520 retry + year_built prioritisation in radius mode.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Budget, getText } from "../http.js";
import { fetchBuildings } from "../cadastre.js";
import { parseCpmrc } from "../cadastre.js";
import { XMLParser } from "fast-xml-parser";
import { bboxAround } from "../geo.js";
import { toUtm } from "../geo.js";
import { areaPoints, scoreCert, rank, findListing, ListingFacts } from "../findListing.js";
import { analyseParcel, roughParcel, yearTier } from "../listingRadius.js";
import { setLayerData, heritageFor, heritageKind } from "../layers.js";
import { screen, summariseHeritage } from "../screen.js";
import { buildServer } from "../mcp.js";
import { EnergyCert } from "../icaen.js";
import type { CadastreUnit } from "../cadastre.js";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
const ok = (body: string) => new Response(body, { status: 200 });

// ======================= 1. tight vs wide area matching + usable_m2 =======================
const cert = (o: Partial<EnergyCert>): EnergyCert => ({ use: "Habitatge", ...o });
const LISTING: ListingFacts = { street: "Clot", areaM2: 98, areaType: "built", floor: "7", yearBuilt: 1964 };

test("area: 75 m² certificate is only a weak, explicitly 'wide fallback' match for 98 m² built", () => {
  const wide = areaPoints(LISTING, 75)!;
  const tight = areaPoints(LISTING, 95)!;
  assert.equal(wide.sig, "close");
  assert.match(wide.why, /wide built→usable fallback/);
  assert.equal(tight.sig, "fits");
  assert.doesNotMatch(tight.why, /wide/);
  assert.ok(tight.pts - wide.pts >= 10, `tight ${tight.pts} vs wide ${wide.pts}`);
  for (const a of [91, 95, 98, 100]) assert.equal(areaPoints(LISTING, a)!.sig, "fits", `${a}`);
  assert.equal(areaPoints(LISTING, 60)!.sig, "miss");
  assert.equal(areaPoints(LISTING, 130)!.sig, "miss");
});

test("area: 75 m² flats neither tie with nor outrank 95–100 m² flats for a 98 m² built listing", () => {
  const mk = (id: string, area: number, n: string) => cert({ id, address: `Carrer del Clot ${n}`, cadastralRef: `${n}${n}${n}${n}${n}${n}${n}DF3814D0001AA`.slice(0, 20), floor: "7", areaM2: area, yearBuilt: 1964 });
  const certs = [mk("a", 75, "1"), mk("b", 95, "2"), mk("c", 100, "3"), mk("d", 91, "4")];
  const scores = Object.fromEntries(certs.map((c) => [c.id, scoreCert(c, LISTING).score]));
  assert.ok(scores.b > scores.a && scores.c > scores.a && scores.d > scores.a, JSON.stringify(scores));
  const order = rank(certs, LISTING, 10).map((b) => b.matches[0].cert.areaM2);
  assert.equal(order.at(-1), 75);
  assert.ok(!rank(certs, LISTING, 10)[0].reasons!.join(" ").includes("wide"));
});

test("usable_m2 is compared tightly with ICAEN (±5% fits, ±10% close, else miss) and wins over the built→usable guess", () => {
  const f: ListingFacts = { ...LISTING, usableM2: 91 };
  assert.equal(areaPoints(f, 91)!.sig, "fits");
  assert.equal(areaPoints(f, 95)!.sig, "fits"); // +4.4 %
  assert.equal(areaPoints(f, 98)!.sig, "close"); // +7.7 % — built area is NOT what ICAEN reports
  assert.match(areaPoints(f, 91)!.why, /usable area 91/);
  assert.equal(areaPoints(f, 75)!.sig, "miss"); // -17.6 % -> miss, not even "close"
  assert.ok(areaPoints(f, 91)!.pts > areaPoints(LISTING, 91)!.pts - 1);
  assert.equal(scoreCert(cert({ areaM2: 75 }), f).signals.area, "miss");
});

test("usable_m2 alone, and area_type 'useful', are read as usable; backward compatible when only area_m2 is given", () => {
  assert.equal(areaPoints({ usableM2: 91 }, 91)!.sig, "fits");
  assert.equal(areaPoints({ areaM2: 91, areaType: "useful" }, 92)!.sig, "fits");
  assert.equal(areaPoints({ areaM2: 91, areaType: "useful" }, 75)!.sig, "miss");
  assert.equal(areaPoints({ areaM2: 98 }, 90)!.sig, "fits"); // areaType omitted = built
  assert.equal(areaPoints({}, 90), undefined);
  assert.equal(areaPoints(LISTING, undefined), undefined);
});

test("Cadastre built area uses area_m2 (built) even when usable_m2 is also given; usable-only is scaled", () => {
  const flat = (m2: number): CadastreUnit => ({ ref: "x", floor: "07", use: "Residencial", areaM2: m2 });
  const both = analyseParcel([flat(99), flat(120)], { ...LISTING, usableM2: 91 });
  assert.equal(both.m2OnFloor, "fits");
  assert.match(both.reasons.join(" "), /98 m² built/);
  // usable-only: 91 usable ≈ 98–127 m² Cadastre
  const usableOnly = analyseParcel([flat(99)], { floor: "7", usableM2: 91 });
  assert.equal(usableOnly.m2OnFloor, "fits");
  assert.match(usableOnly.reasons.join(" "), /91 m² usable/);
  // 75 m² Cadastre flat is not a 98 m² built flat
  assert.equal(analyseParcel([flat(75)], LISTING).m2OnFloor, "miss");
  assert.ok(roughParcel({ ...LISTING, areaM2: undefined, usableM2: 91 }, { parcelRef: "A", dwellings: 10, grossAreaM2: 1100 }).pts >= 3);
});

test("MCP + CLI expose usable_m2", async () => {
  const server = buildServer() as unknown as { _registeredTools: Record<string, { inputSchema: { shape?: Record<string, unknown>; safeParse: (x: unknown) => { success: boolean } } }> };
  const t = server._registeredTools["find_listing_building"];
  assert.ok(t.inputSchema.safeParse({ street: "Clot", area_m2: 98, usable_m2: 91 }).success);
  assert.ok(!t.inputSchema.safeParse({ street: "Clot", usable_m2: -1 }).success);
  const fs = await import("node:fs");
  assert.match(fs.readFileSync(new URL("../cli.js", import.meta.url), "utf8"), /usable/);
});

// ======================= 2. heritage: zone overlay vs individual protection =======================
const square = (x: number, y: number, r: number): { bbox: [number, number, number, number]; rings: [number, number][][] } => ({
  bbox: [x - r, y - r, x + r, y + r],
  rings: [[[x - r, y - r], [x + r, y - r], [x + r, y + r], [x - r, y + r], [x - r, y - r]]],
});
const EIX = [41.3925, 2.1620]; // inside the "Conjunt Especial de l'Eixample" polygon
const [ex, ey] = toUtm(EIX[0], EIX[1]);
const props = (nivell: string, denom: string, extra: Record<string, unknown> = {}) => ({ NIVELL: nivell, DENOMIN: denom, DISTRICTE: "02", ...extra });
const ZONE = { ...square(ex, ey, 800), props: props("CPA_12_PL", "CONJUNT ESPECIAL DE L'EIXAMPLE", { SCONJ_DESC: "Conjunt o entorn protegit", NDESCR_CA: "Polígon de conjunt protegit  (polígon)" }) };
const lvl = (code: string, desc: string, dx: number, dy: number) =>
  ({ ...square(ex + dx, ey + dy, 8), props: props(code, "EDIFICI D'HABITATGES", { SCONJ_DESC: desc }) });
const LEVEL_A = lvl("CPA_01_PL", "Bé cultural d'interès nacional - A", 100, 0);
const LEVEL_B = lvl("CPA_02_PL", "Bé cultural d'interès local - B", 200, 0);
const LEVEL_C = lvl("CPA_03_PL", "Bé d'interès urbanístic - C", 300, 0);
const LEVEL_D = lvl("D", "Documentary", 400, 0);
const at = (dx: number): [number, number] => { // lat/lon of a point dx metres east of the EIX point (UTM x)
  return [EIX[0], EIX[1] + dx / (111320 * Math.cos((EIX[0] * Math.PI) / 180))];
};

test("heritageKind: A/B/C/D and 'sense nivell' are individual; conjunt/entorn polygons are zones", () => {
  assert.deepEqual(heritageKind({ NIVELL: "CPA_01_PL" }), { kind: "individual", level: "A" });
  assert.deepEqual(heritageKind({ NIVELL: "CPA_02_PL" }), { kind: "individual", level: "B" });
  assert.deepEqual(heritageKind({ NIVELL: "CPA_03_PL" }), { kind: "individual", level: "C" });
  assert.deepEqual(heritageKind({ NIVELL: "D" }), { kind: "individual", level: "D" });
  assert.deepEqual(heritageKind({ NIVELL: "CPA_09_PL" }), { kind: "individual", level: undefined });
  for (const n of ["CPA_10_PL", "CPA_11_PL", "CPA_12_PL"]) assert.equal(heritageKind({ NIVELL: n }).kind, "zone");
  assert.equal(heritageKind({ DENOMIN: "CONJUNT ESPECIAL DE L'EIXAMPLE" }).kind, "zone");
});

test("Eixample building inside the Conjunt Especial zone but NOT catalogued: protected=false, zoneOverlay=true", () => {
  setLayerData({ heritage: { source: "t", crs: "utm31", features: [ZONE, LEVEL_C] } });
  const h = heritageFor(EIX[0], EIX[1]) as Record<string, any>;
  assert.equal(h.available, true);
  assert.equal(h.protected, false);
  assert.equal(h.protectedBuilding, false);
  assert.equal(h.level, undefined);
  assert.deepEqual(h.matches, []);
  assert.equal(h.zoneOverlay, true);
  assert.equal(h.zoneOverlays.length, 1);
  assert.match(h.zoneOverlays[0].name, /EIXAMPLE/);
  assert.match(h.note, /Not individually catalogued/);
  assert.match(summariseHeritage(h)!, /Not individually catalogued; inside blanket protection zone: CONJUNT ESPECIAL DE L'EIXAMPLE/);
});

test("individually catalogued building (A/B/C/D) in the same zone: protected=true with its level AND the zone overlay", () => {
  setLayerData({ heritage: { source: "t", crs: "utm31", features: [ZONE, LEVEL_A, LEVEL_B, LEVEL_C, LEVEL_D] } });
  for (const [dx, level] of [[100, "A"], [200, "B"], [300, "C"], [400, "D"]] as const) {
    const [lat, lon] = at(dx);
    const h = heritageFor(lat, lon) as Record<string, any>;
    assert.equal(h.protected, true, level);
    assert.equal(h.protectedBuilding, true);
    assert.equal(h.level, level);
    assert.equal(h.matches.length, 1);
    assert.equal(h.matches[0].level, level);
    assert.equal(h.zoneOverlay, true); // still reported, separately
    assert.match(summariseHeritage(h)!, new RegExp(`Individually catalogued heritage building \\(level ${level}\\); also inside a protection zone`));
  }
});

test("a huge zone polygon cannot crowd out individual records, and zone-only / nothing cases are clean", () => {
  const many = [1, 2, 3, 4].map((i) => ({ ...square(ex, ey, 8 + i), props: props("CPA_03_PL", `EDIFICI ${i}`, { SCONJ_DESC: "Bé d'interès urbanístic - C" }) }));
  setLayerData({ heritage: { source: "t", crs: "utm31", features: [ZONE, ZONE, ZONE, ...many] } });
  const h = heritageFor(EIX[0], EIX[1]) as Record<string, any>;
  assert.equal(h.matches.length, 3);
  assert.ok(h.zoneOverlays.length >= 1 && h.zoneOverlays.length <= 3);
  setLayerData({ heritage: { source: "t", crs: "utm31", features: [LEVEL_A] } });
  const far = heritageFor(41.5, 2.3) as Record<string, any>;
  assert.equal(far.protected, false);
  assert.equal(far.zoneOverlay, false);
  assert.deepEqual(far.zoneOverlays, []);
  assert.equal(summariseHeritage(far), "No heritage protection found.");
  assert.equal(summariseHeritage({ available: false }), undefined);
});

// ======================= 3. screen_building with a parcelRef =======================
const PARCEL = "1844207DF3814D"; // Carrer de València 568 … (listing test parcel)
const PLAT = 41.4074067718481, PLON = 2.18349088850772;
const CPMRC = `<?xml version="1.0"?><consulta_coordenadas xmlns="http://www.catastro.meh.es/"><control><cucoor>1</cucoor><cuerr>0</cuerr></control><coordenadas><coord><pc><pc1>1844207</pc1><pc2>DF3814D</pc2></pc><geo><xcen>${PLON}</xcen><ycen>${PLAT}</ycen><srs>EPSG:4326</srs></geo><ldt>CL INDEPENDENCIA 279 BARCELONA (BARCELONA)</ldt></coord></coordenadas></consulta_coordenadas>`;
const DNPRC = `<consulta_dnp xmlns="http://www.catastro.meh.es/"><control><cudnp>1</cudnp></control><bico><bi><idbi><rc><pc1>1844207</pc1><pc2>DF3814D</pc2><car>0001</car><cc1>B</cc1><cc2>T</cc2></rc></idbi><dt><locs><lous><lourb><loint><pt>03</pt><pu>01</pu></loint></lourb></lous></locs></dt><debi><luso>Residencial</luso><sfc>98</sfc><ant>1964</ant></debi></bi></bico></consulta_dnp>`;

function screenWorld(opts: { cpmrc?: string | number } = {}) {
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (url.includes("Consulta_CPMRC")) return opts.cpmrc === undefined || typeof opts.cpmrc === "string" ? ok(opts.cpmrc ?? CPMRC) : new Response("x", { status: opts.cpmrc });
    if (url.includes("Consulta_DNPRC")) return ok(DNPRC);
    if (url.includes("ine.es/geoserver/ogc/features/v1/collections?")) return ok(JSON.stringify({ collections: [{ id: "secciones_2024" }] }));
    if (url.includes("ine.es/geoserver") && url.includes("/items"))
      return ok(JSON.stringify({ features: [{ properties: { CUSEC: "0801910100" }, geometry: { type: "Polygon", coordinates: [[[2.18, 41.40], [2.19, 41.40], [2.19, 41.41], [2.18, 41.41], [2.18, 41.40]]] } }] }));
    if (url.includes("4hui-un4t")) return ok(JSON.stringify([{ nombre_elements: "7", area_total: "1234", pes_total_t: "21" }]));
    if (url.includes("transparenciacatalunya")) return ok("[]");
    return new Response("unexpected " + url, { status: 500 });
  }) as typeof fetch;
  return calls;
}

test("screen(parcelRef) resolves coordinates from the Cadastre and populates noise, heritage and asbestos", async () => {
  const [hx, hy] = toUtm(PLAT, PLON);
  setLayerData({
    noise: { source: "MES", year: "2017", byRef: { [PARCEL]: { facades: 2, ldenMax: 68.2, lnMax: 60.1, ldenMin: 52, lnMin: 44 } } },
    heritage: { source: "t", crs: "utm31", features: [{ ...square(hx, hy, 1000), props: props("CPA_12_PL", "CONJUNT ESPECIAL DE L'EIXAMPLE", { SCONJ_DESC: "Conjunt o entorn protegit" }) }] },
  });
  const calls = screenWorld();
  const r = await screen(PARCEL, { unitDetail: false, certificates: 0 });
  const cp = calls.find((u) => u.includes("Consulta_CPMRC"))!;
  assert.match(cp, /RefCat=1844207DF3814D/);
  assert.equal(r.locationSource, "cadastre-ref");
  assert.deepEqual([r.location?.lat, r.location?.lon], [PLAT, PLON]);
  assert.equal(r.location?.label, "CL INDEPENDENCIA 279 BARCELONA (BARCELONA)");
  const noise = r.noise as Record<string, any>;
  assert.equal(noise.found, true);
  assert.match(noise.loudestFacade, /very loud/);
  const heritage = r.heritage as Record<string, any>;
  assert.equal(heritage.available, true);
  assert.equal(heritage.protected, false); // only the Eixample zone overlay
  assert.equal(heritage.zoneOverlay, true);
  assert.match(r.heritageSummary!, /blanket protection zone/);
  const asb = r.asbestos as Record<string, any>;
  assert.equal(asb.found, true);
  assert.equal(asb.fibreCementElements, 7);
  assert.equal(asb.censusSection, "0801910100");
  assert.ok(!JSON.stringify(r).includes("Needs an address"));
  assert.equal(r.links.map?.includes(String(PLAT)), true);
  assert.equal(r.cadastre?.yearBuilt, 1964);
});

test("screen(parcelRef): same layers as the address path would get; failure to resolve coordinates is a warning, not a crash", async () => {
  screenWorld({ cpmrc: 500 });
  const r = await screen("1844207DF3814E", { unitDetail: false, certificates: 0 });
  assert.equal(r.location, undefined);
  assert.ok(r.warnings.some((w) => /coordinate lookup/.test(w) && /heritage, asbestos/.test(w)));
  assert.equal((r.heritage as any).available, false);
  assert.match(String((r.heritage as any).note), /Coordinates could not be resolved/);
  assert.equal((r.asbestos as any).available, false);
});

test("parseCpmrc reads xcen/ycen as lon/lat and the address", () => {
  const xml = new XMLParser({ ignoreAttributes: true, removeNSPrefix: true, parseTagValue: false });
  assert.deepEqual(parseCpmrc(xml.parse(CPMRC)), { lat: PLAT, lon: PLON, address: "CL INDEPENDENCIA 279 BARCELONA (BARCELONA)" });
  assert.deepEqual(parseCpmrc(xml.parse("<consulta_coordenadas><lerr><err><cod>1</cod></err></lerr></consulta_coordenadas>")), { address: undefined });
});

// ======================= 4. WFS 520 retry + year_built prioritisation =======================
const wfsFeature = (ref: string, lat: number, lon: number, year: number) =>
  `<gml:featureMember><bu-ext2d:Building gml:id="ES.SDGC.BU.${ref}"><gml:boundedBy><gml:Envelope srsName="urn:ogc:def:crs:EPSG::4326">` +
  `<gml:lowerCorner>${lat - 0.0001} ${lon - 0.0001}</gml:lowerCorner><gml:upperCorner>${lat + 0.0001} ${lon + 0.0001}</gml:upperCorner></gml:Envelope></gml:boundedBy>` +
  `<bu-core2d:dateOfConstruction><bu-core2d:DateOfEvent><bu-core2d:beginning>${year}-01-01T00:00:00</bu-core2d:beginning></bu-core2d:DateOfEvent></bu-core2d:dateOfConstruction>` +
  `<bu-ext2d:currentUse>1_residential</bu-ext2d:currentUse><bu-ext2d:numberOfBuildingUnits>30</bu-ext2d:numberOfBuildingUnits><bu-ext2d:numberOfDwellings>24</bu-ext2d:numberOfDwellings>` +
  `<bu-ext2d:officialArea><bu-ext2d:OfficialArea><bu-ext2d:value uom="m2">2640</bu-ext2d:value></bu-ext2d:OfficialArea></bu-ext2d:officialArea></bu-ext2d:Building></gml:featureMember>`;
const wfsGml = (...f: string[]) => `<?xml version="1.0"?><gml:FeatureCollection>${f.join("")}</gml:FeatureCollection>`;

test("getText: maxRetries / backoff options bound the retries and are charged to the budget", async () => {
  let n = 0;
  globalThis.fetch = (async () => { n++; return new Response("x", { status: 520 }); }) as typeof fetch;
  const b = new Budget(10);
  await assert.rejects(() => getText("https://example.org/a", 1000, b, { maxRetries: 1, backoffMs: 5 }));
  assert.equal(n, 2);
  assert.equal(b.used, 2);
});

for (const status of [520, 502, 503, 504]) {
  test(`WFS tile: one retry after a transient HTTP ${status}, charged to the budget, result returned`, async () => {
    let n = 0;
    globalThis.fetch = (async () => { n++; return n === 1 ? new Response("err", { status }) : ok(wfsGml(wfsFeature("1111111DF3811A", 41.1 + status / 1e5, 2.1, 1964))); }) as typeof fetch;
    const budget = new Budget(10);
    const t0 = Date.now();
    const out = await fetchBuildings(bboxAround(41.1 + status / 1e5, 2.1, 100), budget);
    assert.equal(out.length, 1);
    assert.equal(n, 2);
    assert.equal(budget.used, 2);
    assert.ok(Date.now() - t0 >= 300, "short back-off before the retry");
  });
}

test("WFS tile: at most one retry (two failures = failure, 2 subrequests); non-transient 4xx is not retried", async () => {
  let n = 0;
  globalThis.fetch = (async () => { n++; return new Response("err", { status: 520 }); }) as typeof fetch;
  const budget = new Budget(10);
  await assert.rejects(() => fetchBuildings(bboxAround(41.2, 2.2, 100), budget), /HTTP 520/);
  assert.equal(n, 2);
  assert.equal(budget.used, 2);
  n = 0;
  globalThis.fetch = (async () => { n++; return new Response("nope", { status: 404 }); }) as typeof fetch;
  await assert.rejects(() => fetchBuildings(bboxAround(41.3, 2.3, 100), new Budget(10)));
  assert.equal(n, 1);
});

test("yearTier: within ±5 < unknown < far; a far-year parcel with a kWh hit is promoted to the ±5 tier", () => {
  const f: ListingFacts = { yearBuilt: 1964 };
  assert.deepEqual([1964, 1962, 1960, undefined, 1979, 1984].map((y) => yearTier(f, y)), [0, 0, 0, 1, 2, 2]);
  assert.equal(yearTier(f, 1984, true), 0);
  assert.equal(yearTier({}, 1984), 1);
});

interface Row { [k: string]: string }
test("radius: with a tight budget, parcels built near year_built are examined before 1979/1984 parcels; WFS 520 tile is retried", async () => {
  const lat = 41.4094, lon = 2.1847;
  const north = (m: number) => lat + m / 111_320;
  // far-decade parcels are CLOSER to the pin than the 1964 ones, so plain distance ordering would examine them first
  const parcels = [
    ...[10, 20, 30, 40, 50, 60].map((m, i) => ({ ref: `19790${i}0DF3819A`, year: i % 2 ? 1979 : 1984, m })),
    ...[100, 120, 140, 160, 180].map((m, i) => ({ ref: `19640${i}0DF3819A`, year: [1964, 1964, 1962, 1967, 1964][i], m })),
  ];
  const calls: string[] = [];
  let wfsHits = 0;
  const icaenFar: Row = { // a certificate on a 1984 parcel, no energy figure match: must not jump the queue
    num_cas: "N1", adre_a: "Carrer de VALENCIA", numero: "70", pis: "7", porta: "1", codi_postal: "08026", poblacio: "Barcelona",
    referencia_cadastral: "19790" + "10" + "0DF3819A0001AA", any_construccio: "1984", metres_cadastre: "91",
    us_edifici: "Habitatge individual en bloc d'habitatges", qualificaci_de_consum_d: "G",
    energia_prim_ria_no_renovable: "300.00", emissions_de_co2: "40.00", latitud: String(north(20)), longitud: String(lon),
  };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (url.includes("analisi.transparenciacatalunya.cat")) return ok(JSON.stringify([icaenFar]));
    if (url.includes("wfsBU.aspx")) {
      if (++wfsHits === 1) return new Response("origin error", { status: 520 }); // first attempt of the first tile
      return ok(wfsGml(...parcels.map((p) => wfsFeature(p.ref, north(p.m), lon, p.year))));
    }
    if (url.includes("Consulta_DNPRC")) {
      const ref = new URL(url).searchParams.get("RefCat")!;
      const units = [{ pt: "07", m2: 98 }, { pt: "06", m2: 98 }, { pt: "03", m2: 98 }];
      return ok(`<consulta_dnp xmlns="http://www.catastro.meh.es/"><control><cudnp>3</cudnp></control><lrcdnp>${units.map((u, i) =>
        `<rcdnp><rc><pc1>${ref.slice(0, 7)}</pc1><pc2>${ref.slice(7, 14)}</pc2><car>000${i + 1}</car><cc1>X</cc1><cc2>Y</cc2></rc><dt><locs><lous><lourb><dir><tv>CL</tv><nv>VALENCIA</nv><pnp>${70 + i}</pnp></dir><loint><pt>${u.pt}</pt><pu>01</pu></loint></lourb></lous></locs></dt><debi><luso>Residencial</luso><sfc>${u.m2}</sfc><ant>1964</ant></debi></rcdnp>`).join("")}</lrcdnp></consulta_dnp>`);
    }
    return new Response("unexpected " + url, { status: 500 });
  }) as typeof fetch;

  // 300 m circle -> 4 tiles. cap 16: 1 ICAEN + 4 tiles + 1 retry = 6 used, K = 16 - 6 - RESERVE(2) - 1 = 7 detail calls: all five 1964-ish parcels fit first.
  const budget = new Budget(16);
  const r = await findListing({ lat, lon, radiusM: 300, yearBuilt: 1964, floor: "7", areaM2: 98, usableM2: 91, energyLetter: "G" }, 10, 5, budget);
  const wfsCalls = calls.filter((u) => u.includes("wfsBU.aspx")).length;
  assert.equal(wfsCalls, 5, "4 tiles + exactly one retry of the 520 tile");
  assert.ok(!r.warnings.some((w) => /tile .* failed/.test(w)), r.warnings.join("|"));
  assert.ok(budget.used <= 16);
  const detailed = calls.filter((u) => u.includes("Consulta_DNPRC")).map((u) => new URL(u).searchParams.get("RefCat")!);
  const nearYear = parcels.filter((p) => Math.abs(p.year - 1964) <= 5).map((p) => p.ref);
  for (const ref of nearYear) assert.ok(detailed.includes(ref), `${ref} (near year_built) must be examined; examined: ${detailed.join(",")}`);
  assert.ok(detailed.length >= nearYear.length && detailed.length < parcels.length, "budget was tight: not every parcel examined");
  // the earlier parcels in the list are the far decades; the budget ran out before reaching them all
  const farExamined = detailed.filter((d) => !nearYear.includes(d)).length;
  assert.ok(farExamined <= detailed.length - nearYear.length);
  assert.ok(detailed.slice(0, nearYear.length).every((d) => nearYear.includes(d)), `near-year parcels first, got ${detailed.join(",")}`);
  assert.equal((r as { parcelsExamined: number }).parcelsExamined, detailed.length);
});
