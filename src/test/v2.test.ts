// Tests for v0.2: postcode filter, ±1 floor, Cadastre year override, unit summary,
// listing checks, geometry, noise/heritage layer loading.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { XMLParser } from "fast-xml-parser";
import { buildWhere, floorPoints, rank, applyCadastreYears, ListingFacts } from "../findListing.js";
import { parseDnprc, summariseUnits, facadePhotoUrl, CadastreUnit, pickUnits, isBasementFloor, MAX_UNIT_FETCHES } from "../cadastre.js";
import { checkListing } from "../screen.js";
import { toUtm, distToPolygon } from "../geo.js";
import { EnergyCert } from "../icaen.js";

test("postcode filter in SoQL", () => {
  const w = buildWhere({ street: "Passeig de Maragall", municipality: "Barcelona", postalCode: "08041, 08032" });
  assert.match(w, /codi_postal in \('08041', '08032'\)$/);
  assert.match(w, /upper\(adre_a\) like '%M_R_G_LL%'/);
});

test("±1 floor only for confusable low floors", () => {
  assert.equal(floorPoints("principal", "1").pts, 7);
  assert.equal(floorPoints("entresuelo", "BX").pts, 7);
  assert.equal(floorPoints("1", "2").pts, 7);
  assert.equal(floorPoints("5", "6").pts, -8);
  assert.equal(floorPoints("3", "03").pts, 15);
});

const cert = (o: Partial<EnergyCert>): EnergyCert => ({ use: "Habitatge", ...o });

test("Cadastre year overrides a dirty ICAEN year (Huelva case)", () => {
  // Listing says 1975. ICAEN for the right building says 2024 (renovation), wrong building says 1975.
  const certs = [
    cert({ id: "1", address: "Carrer de Huelva 10", cadastralRef: "1111111DF3811A0001AA", floor: "2", areaM2: 60, yearBuilt: 2024, energyLetter: "E" }),
    cert({ id: "2", address: "Carrer de Huelva 30", cadastralRef: "2222222DF3811A0001AA", floor: "4", areaM2: 90, yearBuilt: 1975, energyLetter: "E" }),
  ];
  const f: ListingFacts = { street: "Huelva", municipality: "Barcelona", areaM2: 70, floor: "2", yearBuilt: 1975, energyLetter: "E" };
  const before = rank(certs, f, 10);
  const years = new Map([["1111111DF3811A", 1975], ["2222222DF3811A", 1975]]);
  const after = applyCadastreYears(before, f, years);
  assert.equal(after[0].number, "10");
  assert.equal(after[0].cadastreYear, 1975);
  assert.deepEqual(after[0].yearFlags, ["ICAEN says 2024, Cadastre says 1975"]);
});

test("facade photo URL", () => {
  assert.equal(
    facadePhotoUrl("2749704yj0624n0001di"),
    "https://ovc.catastro.meh.es/OVCServWeb/OVCWcfLibres/OVCFotoFachada.svc/RecuperarFotoFachadaGet?ReferenciaCatastral=2749704YJ0624N",
  );
});

test("list response keeps floor/door from loint", () => {
  const xml = new XMLParser({ ignoreAttributes: true, removeNSPrefix: true, parseTagValue: false });
  const doc = xml.parse(`<consulta_dnp><lrcdnp><rcdnp><rc><pc1>2749704</pc1><pc2>YJ0624N</pc2><car>0003</car><cc1>A</cc1><cc2>B</cc2></rc>
  <dt><locs><lous><lourb><loint><es>1</es><pt>02</pt><pu>01</pu></loint></lourb></lous></locs></dt></rcdnp></lrcdnp></consulta_dnp>`);
  const r = parseDnprc(doc);
  assert.equal(r.list[0].floor, "02");
  assert.equal(r.list[0].door, "01");
});

test("unit summary excludes garages (Nicaragua 106 case) and checks listing", () => {
  const u = (floor: string, m2: number, use = "Residencial"): CadastreUnit => ({ ref: `X${floor}${m2}`, floor, areaM2: m2, use, yearBuilt: 1972 });
  const units = [
    u("-1", 31, "Almacen-Estacionamiento"), u("-1", 12, "Almacen-Estacionamiento"),
    u("BJ", 140, "Comercial"),
    u("01", 78), u("01", 80), u("02", 78), u("02", 81), u("03", 79), u("03", 80), u("AT", 55),
  ];
  const s = summariseUnits(units, units.length);
  assert.equal(s.residentialUnits, 7);
  assert.deepEqual(s.otherUses, { "Almacen-Estacionamiento": 2, Comercial: 1 });
  assert.deepEqual(s.floors.map((f) => f.floor), ["01", "02", "03", "AT"]);
  assert.equal(s.typicalFlatsPerFloor, 2);
  assert.equal(s.yearBuiltMode, 1972);
  const ok = checkListing(s, 85, "3");
  assert.match(ok[0], /consistent/);
  const bad = checkListing(s, 110, "3");
  assert.match(bad[0], /exceeds/);
  const wrongFloor = checkListing(s, undefined, "5");
  assert.match(wrongFloor[0], /not found/);
});

test("UTM 31N projection matches a known point (Barcelona, Plaça de Catalunya)", () => {
  // Reference from pyproj (EPSG:4258 -> EPSG:25831): 430613.667, 4582051.425
  const [x, y] = toUtm(41.387, 2.1701);
  assert.ok(Math.abs(x - 430613.667) < 0.01, `x=${x}`);
  assert.ok(Math.abs(y - 4582051.425) < 0.01, `y=${y}`);
});

test("point in/near polygon", () => {
  const sq: [number, number][] = [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]];
  assert.equal(distToPolygon([5, 5], [sq]), 0);
  assert.equal(distToPolygon([15, 5], [sq]), 5);
});

test("noise + heritage layers read prepared files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bcn-"));
  writeFileSync(join(dir, "noise.json"), JSON.stringify({ source: "MES", year: "2017", byRef: { "2749704YJ0624N": { facades: 2, ldenMax: 68.2, lnMax: 60.1, ldenMin: 52, lnMin: 44 } } }));
  const [x, y] = toUtm(41.387, 2.1701);
  const ring: [number, number][] = [[x - 5, y - 5], [x + 5, y - 5], [x + 5, y + 5], [x - 5, y + 5], [x - 5, y - 5]];
  writeFileSync(join(dir, "heritage.json"), JSON.stringify({ source: "t", crs: "utm31", features: [{ bbox: [x - 5, y - 5, x + 5, y + 5], rings: [ring], props: { NIVELL: "C" } }] }));
  process.env.DATA_DIR = dir;
  const { noiseFor, heritageFor } = await import(`../layers.js?${Date.now()}`);
  const n = noiseFor("2749704YJ0624N0001DI");
  assert.equal(n.found, true);
  assert.match(n.loudestFacade, /very loud/);
  const h = heritageFor(41.387, 2.1701);
  assert.equal(h.protected, true);
  assert.equal(h.matches[0].NIVELL, "C");
  assert.equal(heritageFor(41.40, 2.19).protected, false);
});

test("parking 'Almacen-Estacionamiento.Uso Residencial' on basement floors is not a flat (Nicaragua 106)", () => {
  const park = (i: number): CadastreUnit => ({ ref: `P${i}`, floor: "-1", areaM2: 31, use: "Almacen-Estacionamiento.Uso Residencial" });
  const flat = (f: string, i: number, m2: number): CadastreUnit => ({ ref: `F${f}${i}`, floor: f, areaM2: m2, use: "Residencial" });
  const units = [...Array.from({ length: 14 }, (_, i) => park(i)), flat("01", 1, 90), flat("01", 2, 92), flat("02", 1, 91), { ref: "B1", floor: "-2", areaM2: 50, use: "Residencial" }];
  const s = summariseUnits(units, units.length);
  assert.equal(s.residentialUnits, 3);
  assert.equal(s.nonResidentialUnits, 15);
  assert.equal(s.m2Median, 91);
  assert.equal(s.otherUses["Almacen-Estacionamiento.Uso Residencial"], 14);
  assert.equal(s.otherUses["Residencial (basement)"], 1);
  assert.deepEqual(s.floors.map((f) => f.floor), ["01", "02"]);
  for (const f of ["-1", "-01", "-02", "S1", "S01", "SS", "ST", "SM", "Sótano"]) assert.ok(isBasementFloor(f), f);
  for (const f of ["01", "BJ", "AT", "1", "SA", "EN"]) assert.ok(!isBasementFloor(f), f);
});

test("unit sampling: capped, claimed floor first, every floor sampled, noted", () => {
  const listed = [] as { ref: string; floor: string }[];
  for (const f of ["-1", "BJ", ...Array.from({ length: 9 }, (_, i) => String(i + 1).padStart(2, "0"))])
    for (let i = 0; i < (f === "-1" ? 14 : 5); i++) listed.push({ ref: `${f}-${i}`, floor: f });
  assert.equal(listed.length, 14 + 50);
  assert.ok(MAX_UNIT_FETCHES <= 35);
  const picked = pickUnits(listed, MAX_UNIT_FETCHES, "5");
  assert.equal(picked.length, MAX_UNIT_FETCHES);
  assert.equal(new Set(picked.map((u) => u.ref)).size, picked.length);
  assert.equal(picked.filter((u) => u.floor === "05").length, 5); // whole claimed floor
  assert.ok(picked.slice(0, 5).every((u) => u.floor === "05"));
  for (let i = 1; i <= 9; i++) assert.ok(picked.some((u) => u.floor === `0${i}`), `floor 0${i} sampled`);
  assert.ok(picked.filter((u) => u.floor === "-1").length <= 2); // basements deprioritised
  const s = summariseUnits(picked.map((u) => ({ ...u, use: "Residencial", areaM2: 70 })), listed.length);
  assert.equal(s.sampled, true);
  assert.match(s.note!, /Sampled 32 of 64/);
  assert.match(checkListing(s, 70, "5").at(-1)!, /Sampled 32 of 64/);
  assert.equal(pickUnits(listed.slice(0, 10), 32).length, 10);
});

test("compact noise file format expands on load", async () => {
  const { normaliseNoise } = await import(`../layers.js?${Date.now()}`);
  const n = normaliseNoise({ source: "s", year: "2017", fmt: 2, byRef: { A: [3, 682, 601, 520, 0] } });
  assert.deepEqual(n.byRef.A, { facades: 3, ldenMax: 68.2, lnMax: 60.1, ldenMin: 52, lnMin: undefined });
});

test("screen(): ICAEN + asbestos run before per-unit Cadastre fetches; total subrequests < 50", async () => {
  const calls: string[] = [];
  const rc = (i: number) => `<rc><pc1>8022810</pc1><pc2>DF2882A</pc2><car>${String(i).padStart(4, "0")}</car><cc1>X</cc1><cc2>Y</cc2></rc>`;
  const parcelXml = `<consulta_dnp><lrcdnp>${Array.from({ length: 56 }, (_, i) => `<rcdnp>${rc(i + 1)}<dt><locs><lous><lourb><loint><es>1</es><pt>${i < 14 ? "-1" : String(Math.floor((i - 14) / 5) + 1).padStart(2, "0")}</pt><pu>01</pu></loint></lourb></lous></locs></dt></rcdnp>`).join("")}</lrcdnp></consulta_dnp>`;
  const unitXml = (u: string) => `<consulta_dnp><bico><bi><idbi><rc><pc1>8022810</pc1><pc2>DF2882A</pc2><car>${u.slice(14, 18)}</car><cc1>X</cc1><cc2>Y</cc2></rc></idbi><dt><locs><lous><lourb><loint><es>1</es><pt>01</pt><pu>01</pu></loint></lourb></lous></locs></dt><debi><luso>Residencial</luso><sfc>80</sfc><ant>1972</ant></debi></bi></bico></consulta_dnp>`;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    const ok = (body: string) => new Response(body, { status: 200 });
    if (url.includes("geocodificador")) return ok(JSON.stringify({ features: [{ geometry: { coordinates: [2.19, 41.4] }, properties: { etiqueta: "x" } }] }));
    if (url.includes("RCCOOR")) return ok(`<consulta_coordenadas><coordenadas><coord><pc><pc1>8022810</pc1><pc2>DF2882A</pc2></pc></coord></coordenadas></consulta_coordenadas>`);
    if (url.includes("Consulta_DNPRC")) {
      const ref = new URL(url).searchParams.get("RefCat")!;
      return ok(ref.length === 14 ? parcelXml : unitXml(ref));
    }
    return ok("[]"); // ICAEN / asbestos / INE: empty
  }) as typeof fetch;
  try {
    const { screen } = await import(`../screen.js?${Date.now()}`);
    const r = await screen("Carrer de Nicaragua 106, Barcelona", { unitDetail: true, claimedFloor: "3" });
    const firstUnit = calls.findIndex((u) => u.includes("Consulta_DNPRC") && new URL(u).searchParams.get("RefCat")!.length > 14);
    const lastLive = calls.map((u, i) => (/transparenciacatalunya|ine\.es/.test(u) ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
    assert.ok(firstUnit > 0 && lastLive >= 0 && lastLive < firstUnit, `ICAEN/asbestos (last at ${lastLive}) must precede unit fetches (first at ${firstUnit})`);
    assert.ok(calls.length < 45, `subrequests: ${calls.length}`);
    assert.equal(r.cadastre.summary.sampled, true);
    assert.equal(r.cadastre.summary.totalUnits, 56);
    assert.match(r.listingCheck.join(" "), /Read \d+ of 56 units/);
  } finally {
    globalThis.fetch = realFetch;
  }
});
