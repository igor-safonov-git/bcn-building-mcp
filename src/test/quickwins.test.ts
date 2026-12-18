// Part A "quick wins": cert_number lookup, value-only search + rarity, caching / bounded concurrency / single WFS call,
// richer listing inputs (floor words, fuel, duplex, elevator, shop) and the listing-text parser. All network stubbed.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Budget, BudgetExceededError, mapLimit } from "../http.js";
import { cached, clearMemoryCache, EDGE_CACHE_HEADROOM } from "../cache.js";
import { buildCertWhere, buildValueWhere, normaliseCertNumber, valueTolerance, EnergyCert } from "../icaen.js";
import { findListing, floorCode, floorPoints, scoreCert, cadastreYears, CandidateBuilding } from "../findListing.js";
import { inferHeating, heatingPoints, normaliseFuel } from "../heating.js";
import { parsePoiText, parseShopText, straightLineForMinutes, explicitPoi } from "../poi.js";
import { withTextClues, floorFromText } from "../textClues.js";
import { buildServer } from "../mcp.js";
import { install, restoreFetch, world, icaenRow, feature, gml, dnprc, flatsTo, callsTo } from "./fixtures.js";

afterEach(() => { restoreFetch(); delete (globalThis as { caches?: unknown }).caches; });
const noEnrich = { enrich: false };

// ---------- 1. cert_number ----------
test("cert_number: normalisation and SoQL", () => {
  assert.equal(normaliseCertNumber(" 8psr vp8t1\n"), "8PSRVP8T1");
  assert.equal(buildCertWhere("8psr-vp8t1"), "upper(num_cas) = '8PSR-VP8T1'");
  assert.throws(() => buildCertWhere("  "), /empty/);
  // SoQL injection attempts are stripped to the allowed alphabet
  assert.equal(buildCertWhere("x' OR '1'='1"), "upper(num_cas) = 'XOR11'");
});

test("cert_number: exact hit => high confidence, façade photo, Cadastre link and Cadastre verification", async () => {
  const ref = "2222222DF3822B";
  install({
    icaen: [icaenRow({ num_cas: "8PSRVP8T1", adre_a: "Carrer CONCA", numero: "21", pis: "1", referencia_cadastral: ref + "0001AA" })],
    dnprc: { [ref]: dnprc(ref, "CONCA", "21", flatsTo(4, 60)) },
  });
  const r = await findListing({ certNumber: " 8psr vp8t1 ", floor: "1", yearBuilt: 1965 }, 5, 5, undefined, noEnrich);
  assert.equal(r.mode, "cert_number");
  assert.match(world.icaenUrls[0], /upper\(num_cas\) = '8PSRVP8T1'/);
  const c = r.candidates[0];
  assert.equal(c.confidence, "high");
  assert.match(c.confidenceWhy!, /certificate number 8PSRVP8T1 matches exactly/);
  assert.match(c.facadePhoto!, /OVCFotoFachada.*ReferenciaCatastral=2222222DF3822B/);
  assert.match(c.cadastreLink!, /2222222DF3822B|rc1=2222222/);
  assert.equal(c.source, "icaen+cadastre");
  assert.equal((c.cadastre as { examined: boolean }).examined, true);
  assert.equal(callsTo("Consulta_DNPRC"), 1);
  assert.ok(c.reasons!.some((x) => /certificate number/.test(x)));
});

test("cert_number: a certificate number ignores the other location inputs; unknown number warns", async () => {
  install({ icaen: [] });
  const r = await findListing({ certNumber: "NOPE12345", street: "Carrer Qualsevol" }, 5, 5, undefined, noEnrich);
  assert.equal(r.mode, "cert_number");
  assert.equal(r.candidates.length, 0);
  assert.ok(r.warnings.some((w) => /No ICAEN certificate with number "NOPE12345"/.test(w)));
});

test("cert_number: Cadastre contradicting the floor keeps 'high' (the number is authoritative) but warns", async () => {
  const ref = "3333333DF3833C";
  install({ icaen: [icaenRow({ num_cas: "ABC123XYZ", referencia_cadastral: ref + "0001AA", numero: "5" })], dnprc: { [ref]: dnprc(ref, "HUELVA", "5", flatsTo(3, 80)) } });
  const r = await findListing({ certNumber: "ABC123XYZ", floor: "9" }, 5, 5, undefined, noEnrich);
  assert.equal(r.candidates[0].confidence, "high");
  assert.ok(r.warnings.some((w) => /no floor 9/.test(w)));
});

// ---------- 2. value-only search + rarity ----------
test("value search: numeric ±2% / min ±0.05 on kWh and CO₂, municipality default and postcodes", () => {
  assert.equal(valueTolerance(1), 0.05);
  assert.equal(valueTolerance(145), 2.9);
  const w = buildValueWhere({ energyKwhM2: 145, co2KgM2: 30, postalCode: "08020, 08019" });
  assert.match(w, /energia_prim_ria_no_renovable between 142\.10 and 147\.90/);
  assert.match(w, /emissions_de_co2 between 29\.40 and 30\.60/);
  assert.match(w, /upper\(poblacio\) like 'B_RC_L_N_'/);
  assert.match(w, /codi_postal in \('08020', '08019'\)/);
  assert.match(buildValueWhere({ co2KgM2: 1 }), /emissions_de_co2 between 0\.95 and 1\.05/);
  assert.throws(() => buildValueWhere({}), /required/);
  assert.match(buildValueWhere({ energyKwhM2: 100, municipality: "Sabadell" }), /upper\(poblacio\) like 'S_B_D_LL'/);
});

const A = "4444444DF3844D", B = "5555555DF3855E", C = "6666666DF3866F";
const rowFor = (ref: string, o: Record<string, string | number> = {}) => icaenRow({ referencia_cadastral: ref + "0001AA", adre_a: "Carrer de " + ref.slice(0, 3), numero: ref.slice(3, 5), ...o });

test("value search: no street or pin needed; a unique kWh+CO₂ fingerprint is HIGH and boosted", async () => {
  install({
    icaen: [rowFor(A, { energia_prim_ria_no_renovable: "145.00", emissions_de_co2: "30.00" }), rowFor(B, { energia_prim_ria_no_renovable: "145.10", emissions_de_co2: "11.00" })],
    dnprc: { [A]: dnprc(A, "AAA", "44", flatsTo(5, 100)), [B]: dnprc(B, "BBB", "55", flatsTo(5, 100)) },
  });
  const r = await findListing({ energyKwhM2: 145, co2KgM2: 30, floor: "3" }, 5, 5, undefined, noEnrich);
  assert.equal(r.mode, "value");
  assert.match(world.icaenUrls[0], /energia_prim_ria_no_renovable between 142\.10 and 147\.90 AND emissions_de_co2 between 29\.40 and 30\.60 AND upper\(poblacio\) like 'B_RC_L_N_'/);
  const top = r.candidates[0];
  assert.equal(top.parcelRef, A);
  assert.equal(top.confidence, "high");
  assert.ok(top.reasons!.some((x) => /unique kWh\+CO₂ fingerprint in Barcelona/.test(x)));
  assert.equal(top.rarity!.count, 1);
  assert.ok(top.bestScore >= 30 + 50 + 25);
  assert.notEqual(r.candidates[1]?.confidence, "high");
  assert.equal(r.candidates[0].source, "icaen+cadastre");
  assert.ok(top.facadePhoto && top.cadastreLink);
});

test("value search: unique fingerprint is NOT high when the Cadastre shows the claimed floor does not exist", async () => {
  install({ icaen: [rowFor(A)], dnprc: { [A]: dnprc(A, "AAA", "44", flatsTo(3, 100)) } });
  const r = await findListing({ energyKwhM2: 145, co2KgM2: 30, floor: "9" }, 5, 5, undefined, noEnrich);
  assert.notEqual(r.candidates[0].confidence, "high");
});

test("value search: 2–3 buildings share the fingerprint => rarity note, not unique; one value only => warning", async () => {
  install({ icaen: [rowFor(A), rowFor(B), rowFor(C, { energia_prim_ria_no_renovable: "300" })], dnprc: {} });
  const r = await findListing({ energyKwhM2: 145, co2KgM2: 30, postalCode: "08020" }, 5, 5, undefined, noEnrich);
  assert.ok(r.candidates[0].reasons!.some((x) => /only 2 buildings in 08020 match kWh\+CO₂/.test(x)));
  assert.match(world.icaenUrls[0], /codi_postal in \('08020'\)/);
  const one = await findListing({ energyKwhM2: 145 }, 5, 5, undefined, noEnrich);
  assert.ok(one.warnings.some((w) => /Only one of energy_kwh_m2/.test(w)));
});

test("value-only input is validated: nothing to search by => error naming every option", async () => {
  install({});
  await assert.rejects(() => findListing({ floor: "3", areaM2: 80 }, 5), /cert_number, or energy_kwh_m2/);
});

// ---------- 3. caching, concurrency, single WFS call ----------
test("cached(): in-memory + Cloudflare Cache API when caches.default exists, safe fallback otherwise", async () => {
  const store = new Map<string, Response>();
  (globalThis as { caches?: unknown }).caches = {
    default: { match: async (r: Request) => store.get(r.url)?.clone(), put: async (r: Request, res: Response) => { store.set(r.url, res.clone()); } },
  };
  clearMemoryCache();
  let n = 0;
  const budget = new Budget(45);
  const fn = async () => ({ v: ++n });
  const a = await cached("edge-k1", fn, { budget });
  assert.equal(store.size, 1);
  assert.match([...store.values()][0].headers.get("cache-control")!, /max-age=21600/);
  clearMemoryCache(); // new isolate: memory empty, edge still warm
  const b = await cached("edge-k1", fn, { budget });
  assert.equal(n, 1);
  assert.deepEqual(b, a);
  // a Cache API that throws must not break anything
  (globalThis as { caches?: unknown }).caches = { default: { match: async () => { throw new Error("x"); }, put: async () => { throw new Error("y"); } } };
  clearMemoryCache();
  assert.deepEqual(await cached("edge-k2", fn, { budget }), { v: 2 });
  // no `caches` at all (Node / CLI / tests)
  delete (globalThis as { caches?: unknown }).caches;
  clearMemoryCache();
  assert.deepEqual(await cached("edge-k3", fn, { budget }), { v: 3 });
  assert.deepEqual(await cached("edge-k3", fn, { budget }), { v: 3 }); // memory hit
  // without a Budget the Cache API is never touched (its calls could not be accounted for)
  (globalThis as { caches?: unknown }).caches = { default: { match: async () => { throw new Error("must not be called"); }, put: async () => { throw new Error("must not be called"); } } };
  assert.deepEqual(await cached("edge-k4", fn), { v: 4 });
  delete (globalThis as { caches?: unknown }).caches;
});

test("cached(): Cache API calls are charged to the Budget (shared subrequest quota) and skipped when it runs low", async () => {
  let calls = 0;
  (globalThis as { caches?: unknown }).caches = { default: { match: async () => { calls++; return undefined; }, put: async () => { calls++; } } };
  try {
    clearMemoryCache();
    const roomy = new Budget(45);
    await cached("charge-1", async () => 1, { budget: roomy });
    assert.equal(calls, 2);
    assert.equal(roomy.used, 2);
    const tight = new Budget(EDGE_CACHE_HEADROOM);
    await cached("charge-2", async () => 2, { budget: tight });
    assert.equal(calls, 2);
    assert.equal(tight.used, 0);
  } finally {
    delete (globalThis as { caches?: unknown }).caches;
  }
});

test("cached(): concurrent callers share one in-flight computation", async () => {
  clearMemoryCache();
  let n = 0;
  const slow = async () => { await new Promise((r) => setTimeout(r, 20)); return ++n; };
  const [x, y, z] = await Promise.all([cached("dup", slow), cached("dup", slow), cached("dup", slow)]);
  assert.deepEqual([x, y, z, n], [1, 1, 1, 1]);
});

test("mapLimit: bounded parallelism, order preserved", async () => {
  let live = 0, peak = 0;
  const out = await mapLimit([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 4, async (x) => { live++; peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, 5)); live--; return x * 2; });
  assert.deepEqual(out, [2, 4, 6, 8, 10, 12, 14, 16, 18, 20]);
  assert.equal(peak, 4);
  assert.deepEqual(await mapLimit([], 4, async (x) => x), []);
});

test("mapLimit + Budget: parallel callers can never exceed the cap", async () => {
  const b = new Budget(6);
  let refused = 0;
  await mapLimit(Array.from({ length: 20 }), 4, async () => { try { b.take(); await new Promise((r) => setTimeout(r, 1)); } catch (e) { if (e instanceof BudgetExceededError) refused++; } });
  assert.equal(b.used, 6);
  assert.equal(refused, 14);
});

const near = (lat: number, lon: number, dN: number) => ({ lat: lat + dN / 111_320, lon });
const streetRows = (spread: number) =>
  [A, B, C].map((ref, i) => { const p = near(41.4, 2.1, i * spread); return rowFor(ref, { adre_a: "Carrer de Huelva", numero: String(10 + i), latitud: p.lat, longitud: p.lon, any_construccio: "2024" }); });

test("street mode: ONE WFS-BU bbox call replaces per-candidate Cadastre year calls", async () => {
  const p = [0, 1, 2].map((i) => near(41.4, 2.1, i * 40));
  install({ icaen: streetRows(40), bu: gml(feature(A, p[0].lat, p[0].lon, 1965), feature(B, p[1].lat, p[1].lon, 1971), feature(C, p[2].lat, p[2].lon, 2005)) });
  const r = await findListing({ street: "Carrer de Huelva", yearBuilt: 1965 }, 10, 5, undefined, noEnrich);
  assert.equal(callsTo("wfsBU"), 1);
  assert.equal(callsTo("Consulta_DNPRC"), 0);
  assert.equal(r.candidates.find((b) => b.parcelRef === A)!.cadastreYear, 1965);
  assert.equal(r.candidates[0].parcelRef, A);
  assert.equal(r.subrequestsUsed, 2); // 1 ICAEN page + 1 WFS
});

test("street mode: far-apart candidates, or a failing WFS, fall back to per-parcel calls (bounded, budgeted)", async () => {
  install({ icaen: streetRows(400) }); // 800 m between the first and the last: bbox too wide for one request
  const r = await findListing({ street: "Carrer de Huelva", yearBuilt: 1965 }, 10, 5, undefined, noEnrich);
  assert.equal(callsTo("wfsBU"), 0);
  assert.equal(callsTo("Consulta_DNPRC"), 3);
  assert.ok(r.subrequestsUsed <= 45);
  // WFS error -> fallback
  install({ icaen: streetRows(40), bu: "<ExceptionReport>boom</ExceptionReport>" });
  const r2 = await findListing({ street: "Carrer de Huelva", yearBuilt: 1965 }, 10, 5, undefined, noEnrich);
  assert.equal(callsTo("Consulta_DNPRC"), 3);
  assert.equal(r2.candidates.length, 3);
});

test("cadastreYears: a tiny budget stops cleanly with a warning", async () => {
  install({ icaen: [] });
  const cands = [A, B, C].map((ref, i) => ({ number: String(i), parcelRef: ref, bestScore: 0, matches: [], ...near(41.4, 2.1, i * 800) })) as CandidateBuilding[];
  const warnings: string[] = [];
  const years = await cadastreYears(cands, new Budget(1), warnings);
  assert.ok(years.size <= 1);
  assert.ok(warnings.some((w) => /budget \(1\) reached/.test(w)));
});

// ---------- 4. richer listing inputs ----------
test("floor mapping: Spanish / Catalan / English words", () => {
  const table: Record<string, string> = {
    bajo: "0", bajos: "0", baixos: "0", "planta baja": "0", "ground floor": "0", PB: "0", BX: "0",
    entresuelo: "EN", entresòl: "EN", entlo: "EN", Mezzanine: "EN",
    principal: "PR", pral: "PR", ppal: "PR",
    ático: "AT", àtic: "AT", atico: "AT", penthouse: "AT",
    sobreático: "SA", sobreàtic: "SA",
    "1r": "1", "2n": "2", "3r": "3", "4t": "4", "5è": "5", "3º": "3", "3ª planta": "3", "planta 3": "3", "Planta 12": "12", "3r 2a": "3", "1º 2ª": "1",
    tercera: "3", segon: "2", primero: "1", sexto: "6", sótano: "-1", semisótano: "-1", soterrani: "-1", "03": "3",
  };
  for (const [k, v] of Object.entries(table)) assert.equal(floorCode(k), v, k);
  assert.equal(floorCode(""), undefined);
  assert.equal(floorCode(undefined), undefined);
});

test("duplex: a ±1 floor difference is accepted (and is not for a normal flat)", () => {
  assert.equal(floorPoints("4", "3", { duplex: true }).pts, 7);
  assert.equal(floorPoints("4", "3").pts, -8);
  assert.equal(floorPoints("4", "6", { duplex: true }).pts, -8);
  const cert = { id: "1", floor: "3", use: "Habitatge" } as EnergyCert;
  assert.equal(scoreCert(cert, { floor: "4", isDuplex: true }).signals.floor, "near");
});

test("heating: fuel inferred from the ICAEN heating emission factor and flags", () => {
  assert.equal(inferHeating({ heatingKwh: 100, heatingCo2: 21 })!.fuel, "gas");
  assert.equal(inferHeating({ heatingKwh: 100, heatingCo2: 17 })!.fuel, "electricity");
  assert.equal(inferHeating({ heatingKwh: 100, heatingCo2: 26 })!.fuel, "gasoil");
  assert.equal(inferHeating({ heatingKwh: 100, heatingCo2: 19 })!.fuel, "mixed");
  assert.equal(inferHeating({ biomass: true })!.fuel, "biomass");
  assert.equal(inferHeating({ heatingKwh: 5, heatingCo2: 1 }), undefined);
  assert.equal(normaliseFuel("Gas natural"), "gas");
  assert.equal(normaliseFuel("gasoil"), "gasoil");
  assert.equal(normaliseFuel("calefacció elèctrica"), "electricity");
  assert.equal(normaliseFuel("pellets"), "biomass");
  assert.equal(normaliseFuel("???"), undefined);
  const gas = { heatingKwh: 100, heatingCo2: 21 } as EnergyCert;
  assert.equal(heatingPoints("gas", gas).pts, 8);
  assert.equal(heatingPoints("electric", gas).pts, -6);
  assert.equal(heatingPoints(undefined, gas).pts, 0);
  const s = scoreCert({ ...gas, id: "1" } as EnergyCert, { heatingFuel: "gas natural" });
  assert.equal(s.signals.heating, "match");
  assert.ok(s.reasons.some((x) => /heating gas/.test(x)));
});

test("heating fuel reaches the ICAEN columns of the value / radius queries", async () => {
  install({ icaen: [rowFor(A, { energia_calefacci: "100", emissions_calefacci: "21" })] });
  await findListing({ energyKwhM2: 145, co2KgM2: 30, heatingFuel: "gas" }, 3, 5, undefined, noEnrich);
  assert.match(world.icaenUrls[0], /\$select=.*energia_calefacci,emissions_calefacci/);
});

test("text parser: walking-time and proximity clues (es / ca / en)", () => {
  const one = (t?: string) => parsePoiText(t);
  assert.deepEqual(one("Piso a 2 min de Verdaguer, reformado"), [{ name: "Verdaguer", minutes: 2, maxDistanceM: 128, kind: "walk", source: "text" }]);
  assert.equal(one("2 min from Verdaguer")[0].name, "Verdaguer");
  assert.equal(one("5 minutes walk from Sagrada Família and the supermarket")[0].name, "Sagrada Família");
  assert.equal(one("a 5 minutos andando de la parada Sagrada Família")[0].minutes, 5);
  assert.equal(one("a 3 minuts a peu del metro Verdaguer")[0].name, "Verdaguer");
  assert.deepEqual(one("near Park Güell").map((c) => [c.name, c.maxDistanceM, c.kind]), [["Park Güell", 400, "near"]]);
  assert.deepEqual(one("junto a Hospital de Sant Pau").map((c) => [c.name, c.maxDistanceM]), [["Hospital de Sant Pau", 150]]);
  assert.equal(one("cerca del metro Verdaguer")[0].name, "Verdaguer");
  assert.equal(one("a prop de la Plaça Catalunya")[0].name, "Plaça Catalunya");
  assert.deepEqual(one("a 300 m de Verdaguer").map((c) => [c.name, c.maxDistanceM]), [["Verdaguer", 300]]);
  assert.deepEqual(one("close to the beach, near Barcelona centre"), []);
  assert.deepEqual(one(undefined), []);
  // same place twice: the tightest constraint wins
  const both = one("2 min from Verdaguer. Near Verdaguer metro");
  assert.equal(both.length, 1);
  assert.equal(both[0].maxDistanceM, 128);
  assert.equal(straightLineForMinutes(10), 640);
  assert.deepEqual(explicitPoi("Verdaguer", 3), { name: "Verdaguer", minutes: 3, maxDistanceM: 192, kind: "walk", source: "explicit" });
  assert.equal(explicitPoi("Verdaguer").maxDistanceM, 400);
  assert.equal(explicitPoi("Verdaguer", undefined, 250).maxDistanceM, 250);
});

test("text parser: ground-floor business and elevator / terrace / duplex / floor words", () => {
  assert.deepEqual(parseShopText("Encima de una farmacia, justo above a bakery"), ["farmacia", "bakery"]);
  assert.deepEqual(parseShopText("sobre un forn"), ["forn"]);
  assert.deepEqual(parseShopText("nothing here"), []);
  const f = withTextClues({ description: "Ático dúplex con terraza, sin ascensor" });
  assert.equal(f.floor, "atico");
  assert.equal(floorCode(f.floor), "AT");
  assert.equal(f.hasElevator, false);
  assert.equal(f.isDuplex, true);
  assert.equal(f.hasTerrace, true);
  assert.equal(withTextClues({ description: "con ascensor", hasElevator: false }).hasElevator, false); // explicit wins
  assert.equal(withTextClues({ description: "Piso con ascensor, 3º planta" }).hasElevator, true);
  assert.equal(floorFromText("tercera planta exterior"), "tercera");
  assert.equal(floorFromText("sin datos"), undefined);
  assert.equal(withTextClues({ street: "x" }).description, undefined);
});

test("MCP tool exposes the new inputs and accepts a cert_number / description-only call", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const server = buildServer();
  const client = new Client({ name: "t", version: "1" });
  const [s, c] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(s), client.connect(c)]);
  const t = (await client.listTools()).tools.find((x) => x.name === "find_listing_building")!;
  const props = (t.inputSchema as { properties: Record<string, unknown> }).properties;
  for (const k of ["cert_number", "heating_fuel", "has_elevator", "has_terrace", "is_duplex", "ground_floor_shop", "description", "poi_constraints", "avoid_tourist_flats"]) assert.ok(k in props, k);
  const onlyText = await client.callTool({ name: "find_listing_building", arguments: { description: "2 min from Verdaguer" } });
  assert.equal(onlyText.isError, true); // text alone cannot locate anything
  install({ icaen: [icaenRow({ num_cas: "ZZZ999AAA", referencia_cadastral: A + "0001AA" })], dnprc: { [A]: dnprc(A, "X", "1", flatsTo(3, 90)) } });
  const ok = await client.callTool({ name: "find_listing_building", arguments: { cert_number: "ZZZ999AAA", description: "near Park Güell", poi_constraints: [{ name: "Verdaguer", max_minutes: 3 }] } });
  assert.notEqual(ok.isError, true);
  const body = JSON.parse((ok.content as { text: string }[])[0].text);
  assert.equal(body.mode, "cert_number");
  assert.equal(body.candidates[0].confidence, "high");
  assert.equal(body.enrichment.poiConstraints.length, 2);
  await client.close();
});

test("text parser: 'principal' as an adjective, a shop 'en planta baja' and 'no tiene ascensor' are not misread", () => {
  const floor = (d: string) => withTextClues({ description: d }).floor;
  assert.equal(floor("Piso de 82 m2 con dormitorio principal y salón"), undefined);
  assert.equal(floor("Calle principal, muy luminoso"), undefined);
  assert.equal(floor("Precioso piso en 3ª planta, habitación principal exterior"), "3");
  assert.equal(floor("Piso en 4ª planta. Farmacia en la planta baja"), "4");
  assert.equal(floor("Hay una panadería en los bajos del edificio"), undefined);
  assert.equal(floor("Piso principal con terraza"), "principal");
  assert.equal(floor("Principal reformado"), "principal");
  assert.equal(floor("Se vende planta baja con patio"), "planta baja");
  for (const d of ["El piso no tiene ascensor", "No dispone de ascensor", "La finca no té ascensor", "No hi ha ascensor"])
    assert.equal(withTextClues({ description: d }).hasElevator, false, d);
  assert.equal(withTextClues({ description: "Finca con ascensor" }).hasElevator, true);
});
