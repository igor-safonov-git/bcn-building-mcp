// The nine improvements after the blind address-identification test. All network stubbed.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { install, restoreFetch, icaenRow, feature, gml, dnprc, flatsTo, plot, world } from "./fixtures.js";
import { findListing, scoreCert, recencyPoints, clock, rank, ListingFacts, CandidateBuilding } from "../findListing.js";
import { analyseParcel, roughParcel, structureBonus, sortAnomalies, EXACT_STRUCTURE_BONUS, Anomaly, UNDIVIDED_POINTS } from "../listingRadius.js";
import { Budget } from "../http.js";
import { queryRef, parseParcelsGml, CadastreUnit } from "../cadastre.js";
import { isWholeBuildingCert, latestPerUnit, daysBeforeListing, mapRow } from "../icaen.js";
import { isNewBuildText, withTextClues } from "../textClues.js";
import { shardIndex, setPreIndex, unitShardKey, CP_MANIFEST } from "../preindex.js";
import { annotateBayes, applyLrOverrides, resetLrTable, lrKeysOf, LR_TABLE, LR_DEFAULTS } from "../bayes.js";
import { parseAtomFloors, parseAtomVacantPlots } from "../scripts/index-cadastre.js";
import { parcelsToCrawl, slimUnit } from "../scripts/index-units.js";
import { offsetPin, caseFromListing, runBenchmark, dumpCase, BenchCase, DumpCase } from "../scripts/benchmark.js";
import { evaluate, fitCounts, hillClimb, crossValidate } from "../scripts/fit-lr.js";
import { distanceM } from "../geo.js";

afterEach(() => { restoreFetch(); setPreIndex(undefined); resetLrTable(); clock.now = () => Date.now(); });

const north = (m: number) => 41.4 + m / 111_320;
const ref = (i: number) => `50000${String(i).padStart(2, "0")}DF3850A`;
const PIN = { lat: 41.4, lon: 2.1 };
const by = (cands: CandidateBuilding[], number: string) => cands.find((c) => c.number === number)!;
type Radius = { anomalies?: Anomaly[]; pagination: { mergedFromEarlierPages: number; rankingScope: string; nextExcludeRefs: string[]; examinedRefs: string[] }; coverage: { examined: number; filtered: number; complete: boolean } };

// ---------- 1. graded structure bonus ----------
test("1: the structure bonus is graded by year distance instead of exact-year only", async () => {
  assert.deepEqual([0, 1, 2, 3, 5, 6].map(structureBonus), [EXACT_STRUCTURE_BONUS, 12, 12, 8, 8, 0]);
  install({
    bu: gml(feature(ref(1), north(20), 2.1, 1963), feature(ref(2), north(60), 2.1, 1965)),
    dnprc: { [ref(1)]: dnprc(ref(1), "GUIPUSCOA", "154", flatsTo(8, 98)).replace(/<ant>1965/g, "<ant>1963"), [ref(2)]: dnprc(ref(2), "GUIPUSCOA", "160", flatsTo(8, 98)) },
  });
  const r = await findListing({ ...PIN, yearBuilt: 1965, floor: "3", areaM2: 98 }, 10);
  const drift = by(r.candidates, "154"), exact = by(r.candidates, "160");
  assert.ok(drift.reasons!.some((x) => /year 1963 \(listing says 1965, ±2\) \+ floor 3 \+ flat size/.test(x)));
  // 3 points of bonus + 14 of year (exact 20, two years off 6) separate them
  assert.equal(exact.bestScore - drift.bestScore, 17);
  assert.ok(drift.evidence!.some((e) => /year ±2/.test(e.signal)));
});

// ---------- 2. undivided buildings ----------
const big: CadastreUnit[] = [{ ref: "X", floor: "00", use: "Residencial", areaM2: 1357, yearBuilt: 1970 }, { ref: "Y", floor: "00", use: "Comercial", areaM2: 200 }];
test("2: one huge residential unit is an undivided building: it gets the neutral credit, nothing is held against it", () => {
  const an = analyseParcel(big, { areaM2: 51, floor: "ático", yearBuilt: 1975 });
  assert.equal(an.undivided, true);
  assert.equal(an.points, UNDIVIDED_POINTS);
  assert.equal(an.floorExists, "unknown");
  assert.match(an.reasons[0], /one undivided unit of 1357 m²/);
  // a normal building is untouched
  assert.equal(analyseParcel(flatsTo(6, 98).map((u, i) => ({ ref: String(i), floor: u.floor, use: "Residencial", areaM2: u.m2 })), { areaM2: 98, floor: "3" }).undivided, undefined);
});

test("2: the pre-filter keeps an undivided block and uses real floor counts when the index has them", () => {
  const f: ListingFacts = { floor: "5", areaM2: 51 };
  assert.equal(roughParcel(f, { parcelRef: ref(1), dwellings: 1, grossAreaM2: 1357 }).drop, undefined);
  assert.match(roughParcel(f, { parcelRef: ref(1), dwellings: 2, grossAreaM2: 180 }).drop!, /only 2 dwellings for floor 5/);
  assert.match(roughParcel(f, { parcelRef: ref(1), dwellings: 30, floorsAboveGround: 4 }).drop!, /4 floors above ground for floor 5/);
  assert.equal(roughParcel(f, { parcelRef: ref(1), dwellings: 2, floorsAboveGround: 7 }).drop, undefined);
  // new-build: the year of the building that used to stand there says nothing
  assert.equal(roughParcel({ yearBuilt: 2026, newBuild: true }, { parcelRef: ref(1), year: 1936 }).drop, undefined);
});

test("2: an undivided block stays a candidate, with or without an ICAEN certificate, and is also listed as an anomaly", async () => {
  const unit = [{ floor: "00", m2: 1357 }];
  install({
    bu: gml(feature(ref(1), north(20), 2.1, 1965, 1), feature(ref(2), north(40), 2.1, 1965, 1)),
    icaen: [icaenRow({ referencia_cadastral: `${ref(1)}0001AA`, numero: "10", latitud: north(20) })],
    dnprc: { [ref(1)]: dnprc(ref(1), "HUELVA", "10", unit), [ref(2)]: dnprc(ref(2), "HUELVA", "12", unit) },
  });
  const r = (await findListing({ ...PIN, yearBuilt: 1965, areaM2: 98 }, 10)) as unknown as Radius & { candidates: CandidateBuilding[] };
  const certified = r.candidates.find((c) => c.parcelRef === ref(1))!;
  assert.equal(certified.source, "icaen+cadastre");
  assert.equal(certified.matches.length, 1);
  assert.ok(certified.reasons!.some((x) => /one undivided unit of 1357 m²/.test(x)));
  assert.equal(r.candidates.find((c) => c.parcelRef === ref(2))!.source, "cadastre");
  assert.deepEqual(r.anomalies!.filter((a) => a.kind === "undivided").map((a) => a.parcelRef), [ref(1), ref(2)]);
});

// ---------- 3. anomalies ----------
test("3: parcels the scoring cannot judge are returned as anomalies instead of vanishing", async () => {
  install({
    bu: gml(feature(ref(1), north(20), 2.1, 1965), feature(ref(2), north(40), 2.1, 1965, 3, "4_3_publicServices"), feature(ref(3), north(60), 2.1, 1900), feature(ref(4), north(80), 2.1, 1966, 1)),
    dnprc: { [ref(1)]: dnprc(ref(1), "HUELVA", "10", flatsTo(8, 98)), [ref(4)]: dnprc(ref(4), "HUELVA", "16", [{ floor: "00", m2: 1357 }]) },
  });
  const r = (await findListing({ ...PIN, yearBuilt: 1965, floor: "ático", areaM2: 98 }, 10)) as unknown as Radius & { warnings: string[] };
  const kinds = Object.fromEntries(r.anomalies!.map((a) => [a.parcelRef, a.kind]));
  assert.deepEqual(kinds, { [ref(4)]: "undivided", [ref(3)]: "prefilter", [ref(2)]: "non_residential" });
  assert.match(r.anomalies!.find((a) => a.kind === "prefilter")!.why, /year 1900 vs 1965/);
  assert.ok(r.anomalies!.every((a) => a.facadePhoto && a.cadastreLink && a.distanceM! <= 150));
  assert.ok(r.warnings.some((w) => /could not be judged normally/.test(w)));
});

test("3: anomaly order — undivided, pre-filtered, other use; a new-build listing puts empty plots first", () => {
  const a = (kind: Anomaly["kind"], d: number): Anomaly => ({ parcelRef: kind + d, kind, why: "", distanceM: d, facadePhoto: "", cadastreLink: "" });
  const list = [a("non_residential", 5), a("no_building", 90), a("prefilter", 10), a("undivided", 80), a("undivided", 20)];
  assert.deepEqual(sortAnomalies(list).map((x) => x.parcelRef), ["undivided20", "undivided80", "prefilter10", "non_residential5", "no_building90"]);
  assert.deepEqual(sortAnomalies(list, true).map((x) => x.kind).slice(0, 2), ["no_building", "non_residential"]);
});

// ---------- 4. new-builds ----------
test("4: 'obra nueva' is read from the text; 'a estrenar' alone is not a new-build", () => {
  assert.equal(isNewBuildText("promocion de obra nueva en hostafrancs"), true);
  assert.equal(isNewBuildText("finca totalmente rehabilitada"), true);
  assert.equal(isNewBuildText("piso reformado a estrenar"), undefined);
  assert.equal(withTextClues({ description: "Obra Nueva. Últimas viviendas" }).newBuild, true);
  assert.equal(withTextClues({ description: "Obra nueva", newBuild: false }).newBuild, false);
});

test("4: the parcel layer is parsed (reference point, else outline centre)", () => {
  const ps = parseParcelsGml(gml(plot(ref(7), 41.4005, 2.1, 480)) + `<cp:CadastralParcel gml:id="ES.SDGC.CP.${ref(8)}"><cp:areaValue uom="m2">90.5</cp:areaValue><gml:posList>10 20 12 20 12 24 10 20</gml:posList></cp:CadastralParcel>`);
  assert.deepEqual(ps[0], { parcelRef: ref(7), areaM2: 480, x: 41.4005, y: 2.1 });
  assert.deepEqual(ps[1], { parcelRef: ref(8), areaM2: 91, x: 11, y: 21 });
});

test("4: a new-build listing gets the plots with no building; an ordinary one costs no parcel request", async () => {
  const w = () => install({
    bu: gml(feature(ref(1), north(20), 2.1, 1936)),
    cp: gml(plot(ref(1), north(20), 2.1, 300), plot(ref(5), north(50), 2.1, 480), plot(ref(6), north(70), 2.1, 12), plot(ref(9), north(400), 2.1, 900)),
    dnprc: { [ref(1)]: dnprc(ref(1), "CREU COBERTA", "109", flatsTo(4, 60)) },
  });
  w();
  const r = (await findListing({ ...PIN, floor: "1", areaM2: 47, description: "Promoción de obra nueva" }, 10)) as unknown as Radius & { warnings: string[]; candidates: CandidateBuilding[] };
  assert.deepEqual(r.anomalies!.map((a) => [a.parcelRef, a.kind]), [[ref(5), "no_building"]]); // built parcel, sliver and far plot are out
  assert.match(r.anomalies![0].why, /plot of 480 m² with no building/);
  assert.ok(r.warnings.some((x) => /New-build listing: 1 parcel/.test(x)));
  assert.ok(r.candidates.some((c) => c.number === "109")); // the 1936 building is still a candidate: no year filter
  w();
  await findListing({ ...PIN, floor: "1", areaM2: 47 }, 10);
  assert.equal(world.calls.filter((u) => u.includes("wfsCP.aspx")).length, 0);
});

// ---------- 5. merged pagination ----------
test("5: a follow-up page re-scores the earlier pages from the cache and returns one merged ranking", async () => {
  const refs = Array.from({ length: 9 }, (_, i) => ref(10 + i));
  install({
    bu: gml(...refs.map((r, i) => feature(r, north(10 + i * 10), 2.1, 1965))),
    dnprc: Object.fromEntries(refs.map((r, i) => [r, dnprc(r, "HUELVA", String(i + 1), flatsTo(8, i === 0 ? 98 : 60))])),
  });
  const facts: ListingFacts = { ...PIN, yearBuilt: 1965, floor: "3", areaM2: 98 };
  const p1 = (await findListing(facts, 30, 5, new Budget(8))) as unknown as Radius & { candidates: CandidateBuilding[] };
  assert.ok(p1.coverage.examined > 0 && p1.coverage.examined < 9);
  assert.equal(p1.pagination.mergedFromEarlierPages, 0);
  const before = world.calls.filter((u) => u.includes("Consulta_DNPRC")).length;
  const p2 = (await findListing({ ...facts, excludeRefs: p1.pagination.nextExcludeRefs }, 30, 5, new Budget(8))) as unknown as Radius & { candidates: CandidateBuilding[] };
  assert.equal(p2.pagination.mergedFromEarlierPages, p1.coverage.examined);
  assert.match(p2.pagination.rankingScope, /^merged/);
  // earlier parcels are in the list, scored as examined, and cost no new request
  for (const r of p1.pagination.examinedRefs) assert.equal((p2.candidates.find((c) => c.parcelRef === r)!.cadastre as { examined: boolean }).examined, true);
  assert.equal(world.calls.filter((u) => u.includes("Consulta_DNPRC")).length - before, p2.coverage.examined - p1.coverage.examined);
  assert.ok(p2.coverage.examined > p1.coverage.examined);
  assert.equal(new Set(p2.pagination.nextExcludeRefs).size, p2.coverage.examined);
  assert.equal(p2.candidates[0].number, "1"); // the only building whose floor-3 flats fit, found on page 1
});

// ---------- 6. pre-indexed unit lists, floors, plots ----------
test("6: unit lists come from the block shard without a live request; a miss goes live", async () => {
  install({ dnprc: { [ref(2)]: dnprc(ref(2), "HUELVA", "12", flatsTo(3, 70)) } });
  const reads: string[] = [];
  const units: CadastreUnit[] = [{ ref: ref(1) + "0001XY", floor: "01", use: "Residencial", areaM2: 98, yearBuilt: 1965, street: "CL HUELVA", portal: "10" }];
  setPreIndex(shardIndex(async (key) => { reads.push(key); return key === unitShardKey(ref(1)) ? { [ref(1)]: units } : undefined; }));
  assert.deepEqual((await queryRef(ref(1))).units, units);
  assert.equal(world.calls.length, 0);
  assert.equal((await queryRef(ref(2))).list.length, 3); // same block shard, parcel not in it
  assert.equal(world.calls.length, 1);
  assert.deepEqual(reads, [unitShardKey(ref(1))]); // the shard is read once per isolate
  assert.equal(unitShardKey("8022810DF2882A"), "units/80228.json.gz");
});

test("6: empty plots are served from the index only when its manifest covers the area", async () => {
  const p = { parcelRef: ref(5), areaM2: 480, lat: 41.4005, lon: 2.1 };
  const box = { south: 41.399, north: 41.402, west: 2.099, east: 2.101 };
  const files: Record<string, unknown> = { [CP_MANIFEST]: { v: 1, bounds: { south: 41.3, north: 41.5, west: 2.0, east: 2.2 }, tiles: ["cp/4140_210.json.gz"] }, "cp/4140_210.json.gz": [p, { ...p, parcelRef: ref(6), lat: 41.409 }] };
  assert.deepEqual(await shardIndex(async (k) => files[k]).vacantPlotsInBBox!(box), [p]);
  assert.equal(await shardIndex(async () => undefined).vacantPlotsInBBox!(box), undefined);
});

test("6: index scripts — floors per parcel from the building parts, plots without a building, crawl list", () => {
  const part = (r: string, n: number, floors: string) => `<bu-ext2d:BuildingPart gml:id="ES.SDGC.BU.${r}_part${n}"><bu-ext2d:numberOfFloorsAboveGround>${floors}</bu-ext2d:numberOfFloorsAboveGround></bu-ext2d:BuildingPart>`;
  const floors = parseAtomFloors(Buffer.from(part(ref(1), 1, "7") + part(ref(1), 2, "1") + part(ref(2), 1, "3") + `<bu-ext2d:BuildingPart gml:id="ES.SDGC.BU.${ref(3)}_part1"><bu-ext2d:numberOfFloorsAboveGround xsi:nil="true"></bu-ext2d:numberOfFloorsAboveGround></bu-ext2d:BuildingPart>`));
  assert.deepEqual([...floors], [[ref(1), 7], [ref(2), 3]]);
  const plots = parseAtomVacantPlots(Buffer.from(gml(plot(ref(1), 41.4, 2.1, 300), plot(ref(5), 41.4005, 2.1, 480), plot(ref(6), 41.4, 2.1, 12))), new Set([ref(1)]));
  assert.deepEqual(plots, [{ parcelRef: ref(5), areaM2: 480, lat: 41.4005, lon: 2.1 }]);
  assert.deepEqual(parcelsToCrawl([{ parcelRef: ref(2), use: "1_residential", lat: 41.4, lon: 2.1 }, { parcelRef: ref(1), lat: 41.4, lon: 2.1 }, { parcelRef: ref(3), use: "2_agriculture" }, { parcelRef: ref(4), use: "1_residential", lat: 41.5, lon: 2.1 }], { south: 41.39, north: 41.41, west: 2.09, east: 2.11 }), [ref(1), ref(2)]);
  assert.deepEqual(slimUnit({ ref: "R", floor: "01", address: "long text", areaM2: 70 }), { ref: "R", floor: "01", areaM2: 70 });
});

// ---------- 7. certificate date, duplicates, whole-building certificates ----------
test("7: a certificate registered shortly before the listing is weak support, never for another floor", () => {
  const c = mapRow(icaenRow({ data_entrada: "2026-10-01T00:00:00.000", escala: "A", motiu_de_la_certificacio: "Compra-venda" }));
  assert.deepEqual([c.registeredAt, c.stair, c.reason], ["2026-10-01", "A", "Compra-venda"]);
  assert.equal(daysBeforeListing("2026-10-01", "2026-12-18"), 78);
  assert.deepEqual(recencyPoints(c, { listedDate: "2026-12-18" }, {}), { pts: 4, sig: "fresh", why: "certificate registered 2026-10-01 (78 days before the listing)" });
  assert.equal(recencyPoints(c, { listedDate: "2027-06-01" }, {}).pts, 2);
  assert.equal(recencyPoints(c, { listedDate: "2029-01-01" }, {}).pts, 0);
  assert.equal(recencyPoints(c, { listedDate: "2026-12-18" }, { floor: "miss" }).pts, 0);
  assert.equal(recencyPoints(c, { listedDate: "2026-01-01" }, {}).pts, 0); // certificate long after the listing
  clock.now = () => Date.parse("2026-12-18");
  const s = scoreCert(c, { floor: "3" });
  assert.equal(s.signals.recency, "fresh");
  assert.ok(lrKeysOf(s.signals).includes("recencyFresh"));
  assert.equal(scoreCert(mapRow(icaenRow()), { floor: "3" }).signals.recency, undefined); // no date in the row: unchanged
});

test("7: a flat certified twice counts once (newest row); a whole-building certificate is not compared with the flat", () => {
  const unit = "8022810DF2882A0049JL";
  const rows = [icaenRow({ referencia_cadastral: unit, pis: "7è", data_entrada: "2023-06-08" }), icaenRow({ referencia_cadastral: unit, pis: "7", data_entrada: "2023-06-10" }), icaenRow({ referencia_cadastral: "8022810DF2882A0034TU" })].map((r) => ({ cert: mapRow(r) }));
  assert.deepEqual(latestPerUnit(rows).map((r) => r.cert.registeredAt), ["2023-06-10", undefined]);
  const whole = mapRow(icaenRow({ referencia_cadastral: "8022810DF2882A", pis: "", porta: "", metres_cadastre: "2655", energia_prim_ria_no_renovable: "240.00", emissions_de_co2: "42.00" }));
  assert.equal(isWholeBuildingCert(whole), true);
  assert.equal(isWholeBuildingCert(mapRow(icaenRow())), false);
  const s = scoreCert(whole, { areaM2: 96, floor: "3", energyKwhM2: 240, co2KgM2: 42 });
  assert.deepEqual([s.signals.kwh, s.signals.area, s.signals.floor], ["exact", undefined, undefined]);
  assert.equal(s.score, 75); // 50 + 25, no −10 for the building's 2,655 m²
  const b = rank(rows.map((r) => r.cert), { street: "Huelva" });
  assert.equal(b[0].matches.length, 2);
});

// ---------- 8. benchmark from real listings ----------
test("8: a real listing becomes a blind case: number hidden, pin moved 85–110 m, always the same way", () => {
  const pin = offsetPin(41.4, 2.1, "idealista-1");
  const d = distanceM(41.4, 2.1, pin.lat, pin.lon);
  assert.ok(d >= 84 && d <= 111, String(d));
  assert.deepEqual(offsetPin(41.4, 2.1, "idealista-1"), pin);
  assert.notDeepEqual(offsetPin(41.4, 2.1, "idealista-2"), pin);
  const c = caseFromListing({ id: "idealista-1", category: "second-hand", address: "Carrer de Huelva 67, Barcelona", facts: { areaM2: 106, floor: "3", certNumber: "2LRHVN0ZB", numberFrom: 60 } }, { parcelRef: ref(1), lat: 41.4, lon: 2.1, number: "67" });
  assert.deepEqual(c.facts, { areaM2: 106, floor: "3", lat: pin.lat, lon: pin.lon, radiusM: 180 });
  assert.deepEqual(c.truth, { parcelRef: ref(1), number: "67" });
  const own = caseFromListing({ id: "x", pin: { lat: 41.41, lon: 2.11, radiusM: 260 }, facts: {} }, { parcelRef: ref(1), lat: 41.4, lon: 2.1 });
  assert.deepEqual([own.facts.lat, own.facts.radiusM], [41.41, 260]);
});

test("8: the report breaks results down by listing type and counts truths that were listed as anomalies", async () => {
  const cand = (r: string, s: number): CandidateBuilding => ({ number: "1", parcelRef: r, bestScore: s, matches: [], signals: { year: "exact" } });
  const cases: BenchCase[] = [
    { id: "a", category: "second-hand", facts: {}, truth: { parcelRef: ref(1) } },
    { id: "b", category: "second-hand", facts: {}, truth: { parcelRef: ref(2) } },
    { id: "c", category: "undivided", facts: {}, truth: { parcelRef: ref(4) } },
  ];
  const dump: DumpCase[] = [];
  const rep = await runBenchmark(cases, async () => ({ candidates: [cand(ref(1), 50), cand(ref(3), 40), cand(ref(2), 30)], anomalies: [{ parcelRef: ref(4) }] }), 10, dump);
  assert.deepEqual(rep.byCategory, { "second-hand": { n: 2, top1: 1, top3: 2, inAnomalies: 0 }, undivided: { n: 1, top1: 0, top3: 0, inAnomalies: 1 } });
  assert.deepEqual([rep.top1, rep.top3, rep.inAnomalies], [1, 2, 1]);
  assert.deepEqual(dump[1].candidates.map((x) => x.hit), [false, false, true]);
  assert.deepEqual(dumpCase(cases[0], [cand(ref(1), 50)]).candidates[0], { hit: true, score: 50, keys: ["yearExact"], extra: 0 });
});

// ---------- 9. fitted likelihood ratios, evidence ranking ----------
/** The truth always has floorMatch; a decoy always has yearExact (which the defaults over-rate against floorMatch + areaMiss). */
const synthetic = (n: number): DumpCase[] => Array.from({ length: n }, (_, i) => ({
  id: `s${i}`,
  candidates: [
    { hit: false, score: 0, keys: ["yearExact", "areaFits"], extra: 0 },
    { hit: true, score: 0, keys: i % 4 ? ["floorMatch", "areaMiss"] : ["floorMatch", "areaFits"], extra: 0 },
    { hit: false, score: 0, keys: ["yearMiss"], extra: 0 },
  ],
}));

test("9: counts + hill climb improve how the true building ranks, deterministically", () => {
  const cases = synthetic(40);
  const before = evaluate(cases, { ...LR_DEFAULTS });
  assert.equal(before.top1, 10); // only the cases where the truth also has areaFits
  const counted = fitCounts(cases, 5);
  assert.ok(counted.table.floorMatch > LR_DEFAULTS.floorMatch);
  assert.deepEqual(counted.counts.floorMatch, { hits: 40, others: 0 });
  const climbed = hillClimb(cases, counted.table);
  assert.equal(evaluate(cases, climbed.table).top1, 40);
  assert.deepEqual(hillClimb(cases, counted.table).table, climbed.table);
  assert.equal(crossValidate(cases, 5, (train) => hillClimb(train, fitCounts(train, 5).table).table).top1, 40);
  // too little data: every ratio keeps its default
  assert.deepEqual(fitCounts(synthetic(3), 5).table, { ...LR_DEFAULTS });
  // a case whose truth is not among the candidates cannot be fitted, and is counted as a miss
  assert.equal(evaluate([{ id: "x", candidates: [{ hit: false, score: 0, keys: [], extra: 0 }] }], { ...LR_DEFAULTS }).found, 0);
});

test("9: RANK_BY=logodds orders by the evidence; fitted ratios replace the defaults", async () => {
  const mk = (n: string, score: number, signals: CandidateBuilding["signals"]): CandidateBuilding => ({ number: n, bestScore: score, matches: [], signals });
  const list = [mk("points", 30, { year: "exact" }), mk("evidence", 20, { floor: "match", area: "fits" })];
  assert.deepEqual(annotateBayes([...list]).map((b) => b.number), ["points", "evidence"]);
  const byEv = annotateBayes([...list], { rankBy: "logodds" });
  assert.deepEqual(byEv.map((b) => b.number), ["evidence", "points"]);
  assert.ok(byEv[0].relativeShare! > byEv[1].relativeShare!);
  assert.deepEqual(applyLrOverrides({ yearExact: 80, certNumber: 2, nonsense: 3, floorMatch: -1 }), ["yearExact"]);
  assert.equal(LR_TABLE.yearExact, 80);
  assert.deepEqual(annotateBayes([...list], { rankBy: "logodds" }).map((b) => b.number), ["points", "evidence"]);
  resetLrTable();
  assert.equal(LR_TABLE.yearExact, LR_DEFAULTS.yearExact);
  // end to end: the option reaches the finder and is reported
  install({ icaen: [icaenRow({ numero: "10" }), icaenRow({ numero: "12", pis: "5" })] });
  const r = (await findListing({ street: "Carrer de Huelva", floor: "3" }, 10, 5, undefined, { rankBy: "logodds" })) as unknown as { rankedBy?: string; candidates: CandidateBuilding[] };
  assert.equal(r.rankedBy, "logodds");
  assert.equal(r.candidates[0].number, "10");
});
