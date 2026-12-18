// Part B: Cadastre INSPIRE addresses, HUT registry, ground-floor census, transit POIs, ITE / elevator, enrichment wiring,
// pre-indexing (D1 / R2 / shards / export scripts), likelihood-ratio scoring and the benchmark harness. All network stubbed.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, statSync, existsSync, readdirSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { Budget, BudgetExceededError } from "../http.js";
import { clearMemoryCache } from "../cache.js";
import { parseAddressGml, resolvePortal, fetchAddresses, portalExists } from "../cadastreAddress.js";
import { mapHut, hutAt, hutPenalty, fetchHutInBBox, mapLocal, shopPattern, shopVerdict, fetchLocalsByParcels, iteStatus, elevatorLikelihood, elevatorPoints, HUT_RESOURCE } from "../openData.js";
import { setTransitData, resolvePoi, evaluatePoi, poiPoints, transitLoaded, parsePoiText } from "../poi.js";
import { findListing, rank, ListingFacts, CandidateBuilding, Signals } from "../findListing.js";
import { evidenceFromSignals, softmax, annotateBayes, brier, logLoss, LR_TABLE, ev } from "../bayes.js";
import { fetchLayerJson } from "../assetLoader.js";
import { certsByNumber, certsByValue, mapRow } from "../icaen.js";
import { fetchBuildings } from "../cadastre.js";
import { bboxAround } from "../geo.js";
import { setPreIndex, shardIndex, d1Index, chainIndexes, indexFromEnv, tileKeyFor, tileKeys, D1Like, PreIndex } from "../preindex.js";
import { shardRows, slimRow, insertSql, SCHEMA_SQL, postcodeOf } from "../scripts/index-icaen.js";
import { toWgs84, parseAtomBuildings, gmlChunks, tilesOf, buInsertSql } from "../scripts/index-cadastre.js";
import { parseEquipament } from "../scripts/build-transit.js";
import { isHit, rankOf, runBenchmark, formatReport, casesFromCert, BenchCase } from "../scripts/benchmark.js";
import worker from "../worker.js";
import { install, restoreFetch, world, icaenRow, feature, gml, dnprc, flatsTo, adGml, callsTo } from "./fixtures.js";

afterEach(() => { restoreFetch(); setPreIndex(undefined); setTransitData([]); clearMemoryCache(); });

const A = "4444444DF3844D", B = "5555555DF3855E";
const p0 = { lat: 41.4, lon: 2.1 };
const north = (m: number) => ({ lat: p0.lat + m / 111_320, lon: p0.lon });
const huelva = (ref: string, n: string, pos: { lat: number; lon: number }, o: Record<string, string | number> = {}) =>
  icaenRow({ referencia_cadastral: ref + "0001AA", adre_a: "Carrer de Huelva", numero: n, latitud: pos.lat, longitud: pos.lon, ...o });
const twoBuildings = (bPos = 300) => [huelva(A, "10", north(0)), huelva(B, "12", north(bPos))];
const facts: ListingFacts = { street: "Carrer de Huelva", yearBuilt: 1965, areaM2: 98 };

// ---------- Cadastre INSPIRE addresses ----------
test("wfsAD: address points with parcel ref, portal, street and postcode; portal resolution", async () => {
  const points = parseAddressGml(adGml([
    { ref: A + "", portal: "10", street: "CL HUELVA", lat: 41.4001, lon: 2.1 },
    { ref: B, portal: "12", street: "CL HUELVA", lat: 41.4002, lon: 2.1 },
    { ref: "9999999DF3899Z", portal: "10", street: "CL OTRA", lat: 41.5, lon: 2.2 },
  ]));
  assert.equal(points.length, 3);
  assert.deepEqual(points[0], { parcelRef: A, portal: "10", street: "CL HUELVA", postalCode: "08020", lat: 41.4001, lon: 2.1, specification: "Entrance" });
  assert.equal(resolvePortal(points, ["HUELVA"], "10B")!.parcelRef, A); // letter ignored
  assert.equal(resolvePortal(points, ["HUELVA"], "99"), undefined);
  assert.equal(resolvePortal(points, ["OTRA"], "10")!.parcelRef, "9999999DF3899Z");
  assert.equal(portalExists(points, ["HUELVA"], "12"), true);
  assert.deepEqual(parseAddressGml("<nothing/>"), []);
  install({ ad: adGml([{ ref: A, portal: "10", street: "CL HUELVA", lat: 41.4, lon: 2.1 }]) });
  const box = bboxAround(41.4, 2.1, 60);
  assert.equal((await fetchAddresses(box)).length, 1);
  await fetchAddresses(box);
  assert.equal(callsTo("wfsAD"), 1); // cached
  assert.match(world.calls[0], /wfsAD\.aspx.*typenames=ad:Address.*bbox=/);
});

// ---------- HUT ----------
test("HUT registry: mapping, matching to a building address, penalty tiers", async () => {
  const huts = [
    { CARRER: "HUELVA", NUM1: "10", LATITUD_Y: "41.4", LONGITUD_X: "2.1", NUMERO_REGISTRE_GENERALITAT: "HUTB-1", NUMERO_PLACES: "4" },
    { CARRER: "HUELVA", NUM1: "10", LATITUD_Y: "41.4", LONGITUD_X: "2.1" },
    { CARRER: "HUELVA", NUM1: "12", LATITUD_Y: "41.4", LONGITUD_X: "2.1" },
    { CARRER: "", NUM1: "1", LATITUD_Y: "41.4", LONGITUD_X: "2.1" },
    { CARRER: "X", NUM1: "1", LATITUD_Y: "abc", LONGITUD_X: "2.1" },
  ].map(mapHut);
  assert.equal(huts.filter(Boolean).length, 3);
  assert.deepEqual(huts[0], { street: "HUELVA", number: "10", letter: undefined, register: "HUTB-1", places: 4, lat: 41.4, lon: 2.1 });
  const ok = huts.filter((h): h is NonNullable<typeof h> => !!h);
  assert.equal(hutAt(ok, "Carrer de Huelva 10").length, 2);
  assert.equal(hutAt(ok, "Carrer HUELVA 12B").length, 0); // 12B vs registry 12: letter handled as number 12 -> 1
  assert.equal(hutAt(ok, "Carrer de Pallars 10").length, 0);
  assert.equal(hutAt(ok, undefined).length, 0);
  assert.equal(hutPenalty(0).pts, 0);
  assert.equal(hutPenalty(1).pts, -2);
  assert.equal(hutPenalty(3).pts, -6);
  assert.equal(hutPenalty(5).pts, -12);
  assert.equal(hutPenalty(2, 10).pts, -6); // 20% of the flats
  assert.equal(hutPenalty(3, 10).pts, -12); // 30% of the flats: HUT-heavy
  assert.equal(hutPenalty(1, 100).pts, -2);
  assert.match(hutPenalty(3, 10).why!, /3 registered tourist flats \(HUT\).*30% of 10 flats.*HUT-heavy/);
});

test("fetchHutInBBox: one request, cached, undefined on failure, budget charged", async () => {
  install({ hut: [{ CARRER: "HUELVA", NUM1: "10", LATITUD_Y: "41.4", LONGITUD_X: "2.1" }] });
  const box = bboxAround(41.4, 2.1, 80);
  const b = new Budget(10);
  const r = await fetchHutInBBox(box, b);
  assert.equal(r!.length, 1);
  assert.equal(b.used, 1);
  assert.match(decodeURIComponent(world.calls[0].replace(/\+/g, " ")), new RegExp(`FROM "${HUT_RESOURCE}" WHERE CAST\\("LATITUD_Y" AS float\\) BETWEEN`));
  await fetchHutInBBox(box, b);
  assert.equal(b.used, 1);
  install({ ckanFails: true });
  assert.equal(await fetchHutInBBox(box), undefined);
  assert.equal(callsTo("opendata-ajuntament"), 3); // HUT lookups are retried twice on 5xx
  await assert.rejects(() => fetchHutInBBox(bboxAround(41.5, 2.2, 80), new Budget(0)), BudgetExceededError);
});

// ---------- ground-floor premises census ----------
test("ground-floor census: shop keywords (es / ca / en) match premises; verdicts", async () => {
  const locals = [
    mapLocal({ Referencia_Cadastral: A, Nom_Activitat: "Forn de pa i pastisseria", Nom_Grup_Activitat: "Quotidià alimentari", Nom_Local: "Forn Sant Jordi" })!,
    mapLocal({ Referencia_Cadastral: A + "0001", Nom_Activitat: "Farmàcia", Nom_Local: "" })!,
  ];
  assert.equal(mapLocal({ Referencia_Cadastral: "123", Nom_Activitat: "x" }), undefined);
  for (const k of ["bakery", "panadería", "forn", "fleca"]) assert.equal(shopVerdict(k, locals).sig, "match", k);
  for (const k of ["pharmacy", "farmàcia", "farmacia"]) assert.equal(shopVerdict(k, locals).sig, "match", k);
  const bank = shopVerdict("bank", locals);
  assert.equal(bank.sig, "other");
  assert.equal(bank.pts, -3);
  assert.equal(shopVerdict("bakery", []).sig, "none");
  assert.equal(shopVerdict("bakery", locals).pts, 12);
  assert.ok(shopPattern("zapatería de lujo").test("zapateria de lujo"));
  install({ locals: [{ Referencia_Cadastral: A, Nom_Activitat: "Farmàcia", Nom_Grup_Activitat: "", Nom_Local: "" }] });
  const got = await fetchLocalsByParcels([A, "bad", A]);
  assert.equal(got!.length, 1);
  assert.equal(callsTo("opendata-ajuntament"), 1);
  assert.deepEqual(await fetchLocalsByParcels([]), []);
});

// ---------- ITE / elevator ----------
test("ITE status and elevator heuristics", () => {
  assert.equal(iteStatus([{ iteCertificate: "ITE-123" }], 1960, 2026).registered, true);
  assert.match(iteStatus([{}], 1960, 2026).note, /older than 45 years/);
  assert.match(iteStatus([{}], 2010, 2026).note, /not required yet/);
  assert.equal(elevatorLikelihood(["1", "2", "3", "4", "5", "6"]), "likely");
  assert.equal(elevatorLikelihood(["1", "2", "3"]), "unlikely");
  assert.equal(elevatorLikelihood(["1", "2", "3", "4"]), "possible");
  assert.equal(elevatorLikelihood(["1", "2", "3", "AT"]), "possible");
  assert.equal(elevatorLikelihood(undefined), "unknown");
  assert.equal(elevatorPoints(true, ["1", "2"]).pts, -6);
  assert.equal(elevatorPoints(true, ["1", "2", "3", "4", "5", "6"]).pts, 2);
  assert.equal(elevatorPoints(undefined, ["1"]).pts, 0);
  assert.equal(elevatorPoints(false, ["1", "2", "3", "4", "5", "6", "7", "8"]).pts, -3);
});

// ---------- transit data ----------
const VERDAGUER = [["Verdaguer", "metro", 41.400393, 2.168086], ["Verdaguer", "metro", 41.399107, 2.16747, "Bailèn"], ["Sagrada Família", "metro", 41.403899, 2.175771, "Mallorca"], ["CATALUNYA", "rail", 41.388108, 2.170436], ["Plaça de Catalunya", "landmark", 41.387, 2.17]];

test("transit resolution and distance scoring", () => {
  assert.equal(transitLoaded(), false);
  setTransitData({ v: 1, p: VERDAGUER });
  assert.equal(transitLoaded(), true);
  assert.equal(resolvePoi("Verdaguer").length, 2);
  assert.equal(resolvePoi("metro verdaguer").length, 2);
  assert.equal(resolvePoi("Estació de Sagrada Família").length, 1);
  assert.equal(resolvePoi("Plaça Catalunya").length, 1); // exact match on the rail station wins over the landmark
  assert.equal(resolvePoi("Sagrada").length, 1);
  assert.equal(resolvePoi("Narnia").length, 0);
  assert.equal(resolvePoi("ab").length, 0);
  const c = parsePoiText("2 min from Verdaguer")[0];
  const within = evaluatePoi(c, 41.4004, 2.1682);
  assert.equal(within.verdict, "within");
  assert.ok(within.distanceM! < 30);
  assert.equal(evaluatePoi(c, 41.4004 + 0.0014, 2.1682).verdict, "near"); // ≈155 m
  assert.equal(evaluatePoi(c, 41.41, 2.18).verdict, "outside");
  assert.equal(evaluatePoi({ ...c, name: "Narnia" }, 41.4, 2.1).resolved, false);
  const pts = poiPoints([within, evaluatePoi(c, 41.41, 2.18)]);
  assert.equal(pts.pts, 12 - 10);
  assert.match(pts.reasons[0], /from Verdaguer \(2 min walk claimed\)/);
  setTransitData(undefined);
  assert.equal(transitLoaded(), false);
});

test("public-data/transit.json.gz: real Open Data BCN exits, tiny, loadable via the ASSETS loader; noise/heritage untouched", async () => {
  const file = "public-data/transit.json.gz";
  assert.ok(existsSync(file));
  assert.ok(statSync(file).size < 1_000_000);
  for (const f of readdirSync("public-data")) if (f.endsWith(".gz")) assert.ok(statSync(`public-data/${f}`).size < 4_000_000, f);
  const raw = readFileSync(file);
  const assets = { fetch: async (req: Request) => (new URL(req.url).pathname === "/transit.json.gz" ? new Response(raw) : new Response("nope", { status: 404 })) };
  const data = await fetchLayerJson(assets, "https://w.example", "transit.json");
  setTransitData(data);
  assert.ok(resolvePoi("Verdaguer").length >= 4);
  assert.ok(resolvePoi("Sagrada Família").length >= 3);
  assert.ok(resolvePoi("Park Güell").length === 1);
  assert.equal(JSON.parse(gunzipSync(raw).toString()).v, 1);
  for (const f of ["assets-gz/noise.json.gz", "assets-gz/heritage.json.gz"]) assert.ok(statSync(f).size > 100_000, f);
  assert.deepEqual(parseEquipament("METRO (L4) - Verdaguer-"), { name: "Verdaguer", line: "L4" });
  assert.deepEqual(parseEquipament("Verdaguer (Bailèn)-"), { name: "Verdaguer", exit: "Bailèn" });
  assert.deepEqual(parseEquipament("Fondo-"), { name: "Fondo" });
  assert.equal(parseEquipament("-"), undefined);
});

// ---------- enrichment wiring (end to end, street mode) ----------
test("HUT-heavy building is down-ranked with avoid_tourist_flats=true (and only reported when false)", async () => {
  const huts = Array.from({ length: 6 }, () => ({ CARRER: "HUELVA", NUM1: "10", LATITUD_Y: "41.4", LONGITUD_X: "2.1" }));
  install({ icaen: twoBuildings(), hut: huts });
  // updated: the penalty is now opt-in (default false), so it is requested explicitly here
  const r = await findListing({ ...facts, avoidTouristFlats: true }, 10);
  assert.deepEqual(r.candidates.map((c) => c.number), ["12", "10"]);
  const heavy = r.candidates[1];
  assert.equal(heavy.touristFlats!.count, 6);
  assert.ok(heavy.reasons!.some((x) => /6 registered tourist flats \(HUT\).*HUT-heavy/.test(x)));
  assert.ok(heavy.evidence!.some((e) => /tourist flats/.test(e.signal) && e.lr < 1));
  assert.equal(r.enrichment.touristFlats, "checked");
  install({ icaen: twoBuildings(), hut: huts });
  const off = await findListing({ ...facts, avoidTouristFlats: false }, 10);
  assert.deepEqual(off.candidates.map((c) => c.number), ["10", "12"]);
  // updated: the registry is now read even without the penalty, to report the count
  assert.equal(callsTo("opendata-ajuntament"), 1);
  assert.equal(off.enrichment.touristFlats, "checked");
});

test("registry down: ranking unchanged, a warning explains", async () => {
  install({ icaen: twoBuildings(), ckanFails: true });
  const r = await findListing({ ...facts, groundFloorShop: "bakery" }, 10);
  assert.deepEqual(r.candidates.map((c) => c.number), ["10", "12"]);
  assert.equal(r.enrichment.touristFlats, "unavailable");
  assert.equal(r.enrichment.groundFloorCensus, "unavailable");
  assert.ok(r.warnings.some((w) => /Tourist-flat registry/.test(w)));
  assert.ok(r.warnings.some((w) => /premises census/.test(w)));
});

test("ground_floor_shop and 'above a pharmacy' in the description promote the matching building", async () => {
  install({ icaen: twoBuildings(), locals: [{ Referencia_Cadastral: B, Nom_Activitat: "Forn de pa i pastisseria", Nom_Grup_Activitat: "", Nom_Local: "Forn Nou" }] });
  const r = await findListing({ ...facts, groundFloorShop: "bakery" }, 10);
  assert.equal(r.candidates[0].number, "12");
  assert.equal(r.candidates[0].groundFloor!.match, "Forn de pa i pastisseria");
  assert.ok(r.candidates[0].reasons!.some((x) => /Forn Nou.*matches "bakery"/.test(x)));
  assert.ok(r.candidates[1].reasons!.some((x) => /no ground-floor premises/.test(x)));
  install({ icaen: twoBuildings(), locals: [{ Referencia_Cadastral: A, Nom_Activitat: "Farmàcia", Nom_Grup_Activitat: "", Nom_Local: "" }] });
  const d = await findListing({ ...facts, description: "Luminoso, encima de una farmacia." }, 10);
  assert.equal(d.candidates[0].number, "10");
  assert.deepEqual(d.enrichment.shops, ["farmacia"]);
});

test("walking-time clue from the description ranks the building near the station first; address points refine the position", async () => {
  setTransitData({ v: 1, p: [["Verdaguer", "metro", north(500).lat + 0.0004, 2.1]] }); // 45 m from building 12, ~490 m from building 10 (first by tie-break)
  install({ icaen: twoBuildings(500), ad: adGml([{ ref: B, portal: "12", street: "CL HUELVA", lat: north(500).lat + 0.0001, lon: 2.1 }]) });
  const r = await findListing({ ...facts, description: "Piso reformado a 2 min de Verdaguer" }, 10);
  assert.equal(r.candidates[0].number, "12");
  const top = r.candidates[0];
  assert.equal(top.poi![0].verdict, "within");
  assert.ok(top.reasons!.some((x) => /m from Verdaguer \(2 min walk claimed\)/.test(x)));
  assert.equal(top.addressPoint!.verified, true);
  assert.equal(top.lat, north(500).lat + 0.0001);
  assert.equal(r.candidates[1].poi![0].verdict, "outside");
  assert.equal(r.enrichment.addressPoints, "used");
  assert.equal(r.enrichment.poiConstraints[0].minutes, 2);
});

test("proximity clues without loaded transit data / unknown place only warn", async () => {
  install({ icaen: twoBuildings() });
  const none = await findListing({ ...facts, description: "a 2 min de Verdaguer" }, 10);
  assert.ok(none.warnings.some((w) => /transit data .* not loaded/.test(w)));
  setTransitData({ p: VERDAGUER });
  install({ icaen: twoBuildings() });
  const unk = await findListing({ ...facts, poiConstraints: [{ name: "Narnia", maxDistanceM: 300, kind: "near", source: "explicit" }] }, 10);
  assert.ok(unk.warnings.some((w) => /Could not place "Narnia"/.test(w)));
});

test("elevator claim vs Cadastre floors and ITE hints flow through the pipeline (value mode reads the Cadastre unit list)", async () => {
  install({ icaen: [huelva(A, "10", north(0), { informe_ins_tecnica_edifici: "ITE-77" })], dnprc: { [A]: dnprc(A, "HUELVA", "10", flatsTo(2, 98)) } });
  const r = await findListing({ energyKwhM2: 145, co2KgM2: 30, hasElevator: true, avoidTouristFlats: false }, 10);
  const c = r.candidates[0];
  assert.equal(c.elevator!.likelihood, "unlikely");
  assert.equal(c.ite!.registered, true);
  assert.ok(c.reasons!.some((x) => /elevator is unlikely/.test(x)));
});

test("enrichment never spends the last subrequests of a small budget", async () => {
  install({ icaen: twoBuildings(), hut: [] });
  const b = new Budget(4);
  const r = await findListing({ ...facts, groundFloorShop: "bakery" }, 10, 5, b);
  assert.ok(b.used <= 4);
  assert.equal(r.enrichment.touristFlats, "skipped");
  assert.equal(r.enrichment.groundFloorCensus, "skipped");
});

// ---------- likelihood ratios ----------
test("likelihood-ratio evidence, softmax and annotateBayes", () => {
  const e = evidenceFromSignals({ kwh: "exact", co2: "close", floor: "match", area: "fits", floorExists: "no", m2OnFloor: "close" } as Signals);
  assert.deepEqual(e.map((x) => x.lr), [LR_TABLE.kwhExact, LR_TABLE.co2Close, LR_TABLE.areaFits, LR_TABLE.floorMatch, LR_TABLE.cadFloorNo, LR_TABLE.cadM2Close]);
  assert.equal(ev("x", Math.E).logLr, 1);
  assert.deepEqual(evidenceFromSignals(undefined), []);
  const p = softmax([0, 0, Math.log(2)]);
  assert.ok(Math.abs(p.reduce((a, b) => a + b, 0) - 1) < 1e-12);
  assert.ok(Math.abs(p[2] - 0.5) < 1e-12);
  assert.deepEqual(softmax([]), []);
  assert.ok(Math.abs(softmax([1000, 1000])[0] - 0.5) < 1e-12); // no overflow
  const bs = [
    { number: "1", bestScore: 90, matches: [], signals: { kwh: "exact", co2: "exact" } },
    { number: "2", bestScore: 10, matches: [], signals: { kwh: "miss" }, extraEvidence: [ev("x", 2)] },
  ] as CandidateBuilding[];
  annotateBayes(bs);
  assert.ok(bs[0].probability! > 0.99);
  assert.ok(Math.abs(bs[0].probability! + bs[1].probability! - 1) < 0.002);
  assert.equal(bs[1].evidence!.length, 2);
  assert.equal(bs[0].logOdds, Math.round((ev("a", LR_TABLE.kwhExact).logLr + ev("b", LR_TABLE.co2Exact).logLr) * 100) / 100);
  const cert = [{ number: "3", bestScore: 1, matches: [] }] as CandidateBuilding[];
  assert.ok(annotateBayes(cert, { certNumber: true })[0].logOdds! > 13);
  assert.ok(brier([{ p: 1, hit: true }, { p: 0, hit: false }]) === 0);
  assert.equal(brier([{ p: 0.5, hit: true }]), 0.25);
  assert.ok(Math.abs(logLoss([{ p: 0.5, hit: true }]) - Math.log(2)) < 1e-9);
  assert.ok(Number.isNaN(brier([])));
});

test("scores and output fields stay backwards compatible; each candidate also carries probability + evidence", async () => {
  install({ icaen: twoBuildings() });
  const r = await findListing({ ...facts, energyKwhM2: 145, co2KgM2: 30, floor: "3" }, 10, 5, undefined, { enrich: false });
  const c = r.candidates[0];
  for (const k of ["score", "bestScore", "confidence", "confidenceWhy", "reasons", "matches", "number", "address", "parcelRef"]) assert.ok(k in c, k);
  assert.equal(c.score, c.bestScore);
  assert.equal(typeof c.probability, "number");
  assert.ok(c.evidence!.length > 0);
  assert.ok(r.candidates.reduce((a, b) => a + b.probability!, 0) > 0.99);
  // pure ranking (no network): scores identical to the points system
  const certs = [mapRow(huelva(A, "10", north(0)))];
  assert.equal(rank(certs, { energyKwhM2: 145, co2KgM2: 30 })[0].bestScore, 75);
});

// ---------- pre-indexing ----------
const row = (o: Record<string, unknown>) => ({ num_cas: "IDX000001", adre_a: "Carrer de Huelva", numero: "10", codi_postal: "08020", poblacio: "Barcelona", referencia_cadastral: A + "0001AA", us_edifici: "Habitatge", energia_prim_ria_no_renovable: 145, emissions_de_co2: 30, ...o });
const memReader = (files: Record<string, unknown>) => async (key: string) => files[key];

test("shard index: value search by postcode from shards, no network; partial or cross-municipality requests fall back", async () => {
  const idx = shardIndex(memReader({ "icaen/08020.json.gz": [row({}), row({ num_cas: "IDX2", energia_prim_ria_no_renovable: 300 })] }));
  setPreIndex(idx);
  install({});
  const r = await certsByValue({ energyKwhM2: 145, co2KgM2: 30, postalCode: "08020" });
  assert.equal(r.certs.length, 1);
  assert.equal(r.certs[0].id, "IDX000001");
  assert.equal(world.calls.length, 0);
  // no postcode -> live (the whole city is not sharded); other municipality -> live; missing shard -> live
  await certsByValue({ energyKwhM2: 145 });
  await certsByValue({ energyKwhM2: 145, postalCode: "08020", municipality: "Sabadell" });
  await certsByValue({ energyKwhM2: 145, postalCode: "08099" });
  assert.equal(world.calls.length, 3);
});

test("shard index: pre-indexed Cadastre buildings equal the live WFS answer and avoid the request", async () => {
  const live = gml(feature(A, 41.4, 2.1, 1965, 20), feature(B, 41.5, 2.5, 1990));
  install({ bu: live });
  const box = bboxAround(41.4, 2.1, 100);
  const fromLive = await fetchBuildings(box);
  clearMemoryCache();
  const tile = tileKeyFor(41.4, 2.1);
  const manifest = { v: 1, bounds: { south: 41.3, north: 41.5, west: 2.0, east: 2.2 }, tiles: [tile] };
  setPreIndex(shardIndex(memReader({ [tile]: fromLive, "bu/_manifest.json": manifest }), { bu: true }));
  const before = world.calls.length;
  const fromIdx = await fetchBuildings(box);
  assert.equal(world.calls.length, before);
  assert.deepEqual(fromIdx.map((f) => f.parcelRef), [A]);
  assert.equal(fromIdx[0].year, 1965);
  assert.deepEqual(tileKeys({ south: 41.399, north: 41.401, west: 2.099, east: 2.101 }), ["bu/4139_209.json.gz", "bu/4139_210.json.gz", "bu/4140_209.json.gz", "bu/4140_210.json.gz"]);
  // a covered but empty area (tile absent from the manifest) is an empty answer, not a fallback
  clearMemoryCache();
  const empty = await fetchBuildings(bboxAround(41.45, 2.15, 80));
  assert.deepEqual(empty, []);
  assert.equal(world.calls.length, before);
  // outside the indexed area, or no manifest and a missing tile => undefined => live WFS
  clearMemoryCache();
  await fetchBuildings(bboxAround(41.9, 2.9, 80));
  assert.equal(callsTo("wfsBU"), 2);
  setPreIndex(shardIndex(memReader({}), { bu: true }));
  clearMemoryCache();
  await fetchBuildings(box);
  assert.equal(callsTo("wfsBU"), 3);
});

const fakeD1 = () => {
  const log: { sql: string; args: unknown[] }[] = [];
  const db: D1Like = { prepare: (sql) => ({ bind: (...args) => ({ all: async <T,>() => { log.push({ sql, args }); return { results: (sql.includes("num_cas = ?") ? [row({ num_cas: String(args[0]) })] : sql.includes("FROM bu_parcels") ? [{ parcel_ref: A, year: 1965, dwellings: 20, building_units: 30, gross_area_m2: 2200, use: "1_residential", south: 41.3, west: 2.0, north: 41.5, east: 2.2, lat: 41.4, lon: 2.1 }] : [row({})]) as T[] }; } }) }) };
  return { db, log };
};

test("D1 index: certificate number, value and building lookups; every query is charged to the Budget", async () => {
  const { db, log } = fakeD1();
  setPreIndex(d1Index(db));
  install({});
  const b = new Budget(10);
  const byNum = await certsByNumber("idx000001", b);
  assert.equal(byNum[0].id, "IDX000001");
  assert.deepEqual(log[0].args, ["IDX000001"]);
  const byVal = await certsByValue({ energyKwhM2: 145, co2KgM2: 30, postalCode: "08020, 08019" }, { budget: b });
  assert.equal(byVal.certs.length, 1);
  assert.match(log[1].sql, /poblacio_norm = \? AND energia_prim_ria_no_renovable BETWEEN \? AND \? AND emissions_de_co2 BETWEEN \? AND \? AND codi_postal IN \(\?,\?\)/);
  assert.deepEqual(log[1].args.slice(0, 1), ["BARCELONA"]);
  const feats = await fetchBuildings(bboxAround(41.4, 2.1, 80), b);
  assert.equal(feats[0].parcelRef, A);
  assert.equal(b.used, 3);
  assert.equal(world.calls.length, 0);
  // budget exhausted: D1 refuses, the live path refuses too => BudgetExceededError, never an over-run
  await assert.rejects(() => certsByNumber("abc123", new Budget(0)), BudgetExceededError);
  // cert-number end-to-end from D1 with zero Socrata requests
  clearMemoryCache();
  const r = await findListing({ certNumber: "IDX000001" }, 5, 5, new Budget(45), { enrich: false });
  assert.equal(r.candidates[0].confidence, "high");
  assert.equal(callsTo("analisi.transparenciacatalunya"), 0);
});

test("index chaining: first answer wins, errors and misses fall through, nothing bound => undefined", async () => {
  const a: PreIndex = { certRowsByNumber: async () => { throw new Error("d1 down"); } };
  const b: PreIndex = { certRowsByNumber: async () => [row({ num_cas: "FROMB" })] };
  const chain = chainIndexes(undefined, a, b)!;
  assert.equal((await chain.certRowsByNumber!("X"))![0].num_cas, "FROMB");
  assert.equal(await chain.certRowsByValue!({ municipality: "Barcelona", postcodes: [] }), undefined);
  assert.equal(chainIndexes(undefined), undefined);
  const c: PreIndex = { certRowsByNumber: async () => { throw new BudgetExceededError(1); } };
  await assert.rejects(() => chainIndexes(c, b)!.certRowsByNumber!("X"), BudgetExceededError);
  assert.equal(indexFromEnv({}, "https://w"), undefined);
  assert.ok(indexFromEnv({ ICAEN_DB: fakeD1().db }, "https://w"));
  assert.ok(indexFromEnv({ INDEX_BUCKET: { get: async () => null } }, "https://w"));
  assert.equal(indexFromEnv({ ASSETS: { fetch: async () => new Response("") } }, "https://w"), undefined); // assets index is opt-in
  assert.ok(indexFromEnv({ ASSETS: { fetch: async () => new Response("") }, INDEX_ASSETS: "1" }, "https://w"));
});

test("Worker: loads transit.json.gz from ASSETS and prefers bound D1, still answering plain MCP calls", async () => {
  const raw = readFileSync("public-data/transit.json.gz");
  const { db, log } = fakeD1();
  const assets = { fetch: async (req: Request) => (new URL(req.url).pathname === "/transit.json.gz" ? new Response(raw) : new Response("nope", { status: 404 })) };
  const body = (m: unknown) => new Request("https://w.example/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify(m) });
  const init = await worker.fetch(body({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } }), { ASSETS: assets, ICAEN_DB: db } as never);
  assert.equal(init.status, 200);
  assert.equal(transitLoaded(), false); // assets are loaded only by the tools that read them
  install({});
  const call = await worker.fetch(body({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "find_listing_building", arguments: { cert_number: "IDX000001", description: "2 min from Verdaguer" } } }), { ASSETS: assets, ICAEN_DB: db } as never);
  assert.equal(call.status, 200);
  assert.doesNotMatch(await call.text(), /"isError":true/);
  assert.ok(resolvePoi("Verdaguer").length > 0);
  assert.ok(log.some((l) => /num_cas = \?/.test(l.sql)));
  assert.equal(callsTo("analisi.transparenciacatalunya"), 0);
  assert.equal((await worker.fetch(new Request("https://w.example/health"), {} as never)).status, 200);
});

test("index export scripts: shards, D1 SQL, ATOM (UTM) parsing and tiling", () => {
  const rows = [
    { ...row({}), codi_postal: "8020", us_edifici: "Habitatge individual", energia_prim_ria_no_renovable: "145.5", latitud: "41.4", pis: "3" },
    { ...row({ num_cas: "O1", us_edifici: "Oficines" }) },
    { ...row({ num_cas: "Q'1", adre_a: "Carrer d'Amunt" }) },
  ];
  const shards = shardRows(rows);
  assert.deepEqual([...shards.keys()], ["08020"]);
  assert.equal(shards.get("08020")!.length, 2); // office dropped
  assert.equal(shards.get("08020")![0].energia_prim_ria_no_renovable, 145.5);
  assert.equal(postcodeOf({ codi_postal: "8020" }), "08020");
  assert.ok(!("comarca" in slimRow({ comarca: "x", num_cas: "1" })));
  const sql = insertSql(rows);
  assert.match(sql, /INSERT OR REPLACE INTO icaen_certs/);
  assert.match(sql, /'Q''1'/);
  assert.match(sql, /'BARCELONA'\)/);
  assert.match(SCHEMA_SQL, /CREATE TABLE IF NOT EXISTS icaen_certs[\s\S]*num_cas TEXT PRIMARY KEY[\s\S]*CREATE TABLE IF NOT EXISTS bu_parcels/);
  assert.match(SCHEMA_SQL, /idx_icaen_value ON icaen_certs \(poblacio_norm, energia_prim_ria_no_renovable\)/);
  // ATOM building.gml: EPSG:25831 envelopes -> WGS84; two buildings on one parcel merge
  const utm = (e: number, n: number) => `${e} ${n}`;
  const atom = (ref: string, year: number, dw: number) =>
    `<gml:featureMember><bu-ext2d:Building gml:id="ES.SDGC.BU.${ref}"><gml:boundedBy><gml:Envelope srsName="urn:ogc:def:crs:EPSG::25831"><gml:lowerCorner>${utm(430400, 4583390)}</gml:lowerCorner><gml:upperCorner>${utm(430420, 4583410)}</gml:upperCorner></gml:Envelope></gml:boundedBy>` +
    `<bu-core2d:dateOfConstruction><bu-core2d:DateOfEvent><bu-core2d:beginning>${year}-01-01T00:00:00</bu-core2d:beginning></bu-core2d:DateOfEvent></bu-core2d:dateOfConstruction><bu-ext2d:currentUse>1_residential</bu-ext2d:currentUse><bu-ext2d:numberOfDwellings>${dw}</bu-ext2d:numberOfDwellings></bu-ext2d:Building></gml:featureMember>`;
  const buf = Buffer.from(`<?xml?><gml:FeatureCollection>${atom(A, 1970, 4)}${atom(A, 1950, 6)}${atom(B, 2001, 3)}</gml:FeatureCollection>`, "latin1");
  const feats = parseAtomBuildings(buf);
  assert.equal(feats.length, 2);
  const a = feats.find((f) => f.parcelRef === A)!;
  assert.equal(a.year, 1950);
  assert.equal(a.dwellings, 10);
  assert.ok(Math.abs(a.lat! - 41.3996) < 0.01 && Math.abs(a.lon! - 2.167) < 0.01, `${a.lat},${a.lon}`);
  assert.ok(a.envelope!.south < a.envelope!.north && a.envelope!.west < a.envelope!.east);
  assert.equal(toWgs84({ parcelRef: "X", envelope: { south: 41.4, north: 41.5, west: 2.1, east: 2.2 } }).envelope!.south, 41.4); // WFS degrees pass through
  assert.equal([...gmlChunks(buf, 50)].join(""), buf.toString("latin1")); // chunking loses nothing
  assert.ok([...gmlChunks(buf, 50)].length > 1);
  assert.equal(parseAtomBuildings(buf).length, 2);
  assert.equal(tilesOf(feats).size, 1);
  assert.match(buInsertSql(feats), /INSERT OR REPLACE INTO bu_parcels .*VALUES\n\('4444444DF3844D',1950,10/);
});

// ---------- benchmark ----------
const truthCase = (id: string, number: string): BenchCase => ({ id, facts: { street: "x" }, truth: { number } });

test("benchmark: hit rules, ranks, top-1 / top-5, MRR, calibration", async () => {
  const mk = (number: string, parcelRef?: string, probability = 0.5, confidence = "low") => ({ number, parcelRef, probability, confidence, bestScore: 0, matches: [] }) as CandidateBuilding;
  assert.equal(isHit(mk("12", A), { parcelRef: A }), true);
  assert.equal(isHit(mk("12", A), { parcelRef: B, number: "12" }), false); // parcel ref wins when both are known
  assert.equal(isHit(mk("12B"), { number: "12 b" }), true);
  assert.equal(isHit(mk("12"), {}), false);
  assert.equal(rankOf([mk("1"), mk("2"), mk("3")], { number: "3" }), 3);
  assert.equal(rankOf([mk("1")], { number: "9" }), undefined);
  const cases = [truthCase("c1", "1"), truthCase("c2", "3"), truthCase("c3", "9"), truthCase("c4", "1")];
  const rep = await runBenchmark(cases, async (f, top) => {
    if (cases[3].facts === f) throw new Error("boom");
    return { candidates: [mk("1", undefined, 0.9, "high"), mk("2"), mk("3")].slice(0, top) };
  });
  // c1 hit #1, c2 hit #3, c3 miss, c4 error
  assert.equal(rep.cases, 4);
  assert.equal(rep.evaluated, 3);
  assert.equal(rep.top1, 1);
  assert.equal(rep.top5, 2);
  assert.ok(Math.abs(rep.mrr - (1 + 1 / 3) / 3) < 1e-12);
  assert.deepEqual(rep.byConfidence.high, { n: 3, top1: 1 });
  assert.ok(rep.brier > 0);
  const text = formatReport(rep);
  assert.match(text, /top-1: 1\/3 = 33\.3%/);
  assert.match(text, /ERR .*boom/);
  assert.match(formatReport(await runBenchmark([], async () => ({ candidates: [] }))), /top-1: 0\/0 = n\/a/);
});

test("benchmark fixtures: sample file is valid and casesFromCert builds 3 variants", () => {
  const fx = JSON.parse(readFileSync("fixtures/benchmark.sample.json", "utf8")) as { cases: BenchCase[] };
  assert.ok(fx.cases.length >= 15);
  for (const c of fx.cases) {
    assert.ok(c.id && c.facts && c.truth.parcelRef!.length === 14, c.id);
    assert.ok(!("number" in c.facts) && !("excludeNumbers" in c.facts));
  }
  assert.ok(fx.cases.some((c) => c.id.endsWith("[value-only]") && !c.facts.street));
  const cs = casesFromCert({ adre_a: "Carrer  de Huelva", numero: "70", pis: "3", porta: "1", codi_postal: "08020", poblacio: "Barcelona", referencia_cadastral: A + "0001AA", metres_cadastre: "50", any_construccio: "1965", qualificaci_de_consum_d: "E", energia_prim_ria_no_renovable: "145.2", emissions_de_co2: "30.1" });
  assert.deepEqual(cs.map((c) => c.id.split(" ").pop()), ["[values]", "[no-energy]", "[value-only]"]);
  assert.equal(cs[1].facts.areaM2, 56);
  assert.equal(cs[0].facts.usableM2, 50);
  assert.deepEqual(cs[0].truth, { parcelRef: A, number: "70" });
});

test("tie-break: two certificates both 'exact' (±0.05) — the one with the closest kWh/CO₂ ranks first, deterministically", async () => {
  const rows = [
    icaenRow({ referencia_cadastral: A + "0001AA", adre_a: "Carrer A", numero: "1", energia_prim_ria_no_renovable: "122.01", emissions_de_co2: "25.81" }),
    icaenRow({ referencia_cadastral: B + "0001AA", adre_a: "Carrer B", numero: "2", energia_prim_ria_no_renovable: "122.05", emissions_de_co2: "25.78" }),
  ];
  install({ icaen: rows });
  const r = await findListing({ energyKwhM2: 122.05, co2KgM2: 25.78 }, 5, 5, undefined, { enrich: false });
  assert.equal(r.candidates[0].parcelRef, B);
  assert.equal(r.candidates[0].energyDeviation, 0);
  assert.ok(r.candidates[1].energyDeviation! > 0);
  assert.equal(r.candidates[0].bestScore, r.candidates[1].bestScore); // same points, ordered by deviation only
  install({ icaen: [...rows].reverse() });
  const again = await findListing({ energyKwhM2: 122.05, co2KgM2: 25.78 }, 5, 5, undefined, { enrich: false });
  assert.deepEqual(again.candidates.map((c) => c.parcelRef), r.candidates.map((c) => c.parcelRef));
});

test("shard index: remote (R2 / asset) shard reads are charged to the Budget, local ones are not", async () => {
  const read = async () => [];
  const q = { municipality: "Barcelona", postcodes: ["08020", "08018"] };
  const remote = new Budget(45), local = new Budget(45);
  await shardIndex(read, { remote: true }).certRowsByValue!(q, remote);
  await shardIndex(read).certRowsByValue!(q, local);
  assert.equal(remote.used, 2);
  assert.equal(local.used, 0);
});

test("Worker: a request arriving while the assets are still loading also waits for the transit data", async () => {
  const worker = (await import("../worker.js")).default;
  setTransitData(undefined);
  const gz = readFileSync("public-data/transit.json.gz");
  const env = {
    ASSETS: {
      fetch: async (req: Request) => {
        await new Promise((r) => setTimeout(r, 20));
        return req.url.endsWith("transit.json.gz") ? new Response(gz) : new Response("nf", { status: 404 });
      },
    },
  };
  install({});
  const call = () =>
    worker.fetch(new Request("https://x.example/internal/find", { method: "POST", body: JSON.stringify({ facts: { certNumber: "NOPE0000", description: "2 min from Verdaguer" } }) }), env);
  const first = call();
  await call().then(() => assert.equal(transitLoaded(), true));
  await first;
});

test("radius mode with the edge cache: fetch + Cache API calls stay within the budget and the HUT check still runs", async () => {
  const refs = Array.from({ length: 40 }, (_, i) => `${String(1000000 + i)}DF3811A`);
  install({ bu: gml(...refs.map((ref, i) => feature(ref, 41.4 + (i % 8) * 0.00012, 2.1 + Math.floor(i / 8) * 0.00012, 1965))) });
  let cacheOps = 0;
  (globalThis as { caches?: unknown }).caches = { default: { match: async () => { cacheOps++; return undefined; }, put: async () => { cacheOps++; } } };
  try {
    const r = await findListing({ lat: 41.4, lon: 2.1, radiusM: 200, yearBuilt: 1965 });
    assert.ok(cacheOps > 0);
    assert.equal(world.calls.length + cacheOps, r.subrequestsUsed);
    assert.ok(r.subrequestsUsed <= 45);
    assert.equal(r.enrichment.touristFlats, "checked");
  } finally {
    delete (globalThis as { caches?: unknown }).caches;
    restoreFetch();
  }
});

test("radius mode: one mis-located certificate from another town does not switch off the Barcelona open-data checks", async () => {
  const row = (o: Record<string, string>) => icaenRow({ latitud: "41.4", longitud: "2.1", ...o });
  install({
    icaen: [
      row({ referencia_cadastral: "1111111DF3811A0001AA", numero: "70" }),
      row({ referencia_cadastral: "2222222DF3811A0001AA", numero: "72" }),
      row({ referencia_cadastral: "3333333DF3811A0001AA", numero: "1", poblacio: "Badalona" }),
    ],
  });
  try {
    const r = await findListing({ lat: 41.4, lon: 2.1, radiusM: 100 });
    assert.equal(r.enrichment.touristFlats, "checked");
  } finally {
    restoreFetch();
  }
});
