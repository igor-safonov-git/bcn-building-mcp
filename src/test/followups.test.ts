// Follow-ups to the blind-test improvements: compact output, certificate-to-unit join, certificate reason, distance signal,
// ground-truth capture, live smoke checks. All network stubbed.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { install, restoreFetch, icaenRow, feature, gml, dnprc, flatsTo, plot } from "./fixtures.js";
import { findListing, scoreCert, reasonMatches, unitM2Signal, CandidateBuilding } from "../findListing.js";
import { mapRow } from "../icaen.js";
import { buildServer } from "../mcp.js";
import { compactResult, compactCandidate, renderResult, EXPLANATORY_KEYS } from "../compact.js";
import { normaliseListing, addListing, hasHouseNumber } from "../groundTruth.js";
import { applyLrOverrides, resetLrTable, lrKeysOf } from "../bayes.js";
import { checkIcaen, checkBuildings, checkParcels, checkUnits, checkAtom } from "../scripts/smoke.js";
import { parseBuildingsGml, parseParcelsGml, parseDnprc } from "../cadastre.js";
import { TUNABLE } from "../scripts/fit-lr.js";
import { XMLParser } from "fast-xml-parser";

afterEach(() => { restoreFetch(); resetLrTable(); });

const north = (m: number) => 41.4 + m / 111_320;
const ref = (i: number) => `60000${String(i).padStart(2, "0")}DF3860A`;
const PIN = { lat: 41.4, lon: 2.1 };
const two = () => install({
  bu: gml(feature(ref(1), north(20), 2.1, 1965), feature(ref(2), north(120), 2.1, 1965)),
  // unit 3 of each building is on floor 03; building 1's flats are 98 m² built, building 2's 140 m²
  dnprc: { [ref(1)]: dnprc(ref(1), "HUELVA", "10", flatsTo(8, 98)), [ref(2)]: dnprc(ref(2), "HUELVA", "30", flatsTo(8, 140)) },
  icaen: [
    icaenRow({ referencia_cadastral: `${ref(1)}0003XY`, numero: "10", pis: "3", metres_cadastre: "90", latitud: north(20), motiu_de_la_certificacio: "Compra-venda" }),
    icaenRow({ referencia_cadastral: `${ref(2)}0003XY`, numero: "30", pis: "3", metres_cadastre: "90", latitud: north(120), motiu_de_la_certificacio: "Lloguer" }),
  ],
});
const by = (cands: CandidateBuilding[], number: string) => cands.find((c) => c.number === number)!;

// ---------- certificate -> Cadastre unit ----------
test("the certificate is joined to its own Cadastre unit: that flat's built m² separates two identical certificates", async () => {
  assert.deepEqual([98, 80, 140, undefined].map((m) => unitM2Signal({ areaM2: 98 }, m)), ["fits", "close", "miss", undefined]);
  assert.equal(unitM2Signal({ usableM2: 90 }, 98), undefined); // only a built area is compared with the Cadastre's built m²
  two();
  const r = await findListing({ ...PIN, areaM2: 98, usableM2: 90, floor: "3", yearBuilt: 1965 }, 10);
  const a = by(r.candidates, "10"), b = by(r.candidates, "30");
  assert.equal(a.signals!.unitM2, "fits");
  assert.equal(b.signals!.unitM2, "miss");
  assert.equal(a.matches[0].unitBuiltM2, 98);
  assert.ok(a.reasons!.some((x) => /the certified unit is 98 m² built in the Cadastre \(fits 98 m² built\)/.test(x)));
  assert.ok(a.evidence!.some((e) => /certified unit's built m² fits/.test(e.signal)));
  assert.equal(r.candidates[0].number, "10");
});

// ---------- certificate reason ----------
test("a certificate issued for the listing's operation is weak support, and never a penalty", () => {
  assert.deepEqual([reasonMatches("Compra-venda", "sale"), reasonMatches("Lloguer", "rent"), reasonMatches("Alquiler", "rent"), reasonMatches("Lloguer", "sale"), reasonMatches(undefined, "sale"), reasonMatches("Lloguer", undefined)], [true, true, true, false, false, false]);
  const sale = mapRow(icaenRow({ motiu_de_la_certificacio: "Compra-venda" }));
  const base = scoreCert(sale, { floor: "3" });
  const hit = scoreCert(sale, { floor: "3", operation: "sale" });
  assert.equal(hit.score - base.score, 2);
  assert.equal(hit.signals.reason, "match");
  assert.equal(scoreCert(sale, { floor: "3", operation: "rent" }).score, base.score);
  assert.equal(scoreCert(sale, { floor: "5", operation: "sale" }).signals.reason, undefined); // another floor's certificate
});

// ---------- distance ----------
test("distance from the pin is recorded as a signal but stays neutral until a ratio is fitted", async () => {
  two();
  const r = await findListing({ ...PIN, areaM2: 98, floor: "3", yearBuilt: 1965 }, 10);
  assert.deepEqual([by(r.candidates, "10").signals!.distance, by(r.candidates, "30").signals!.distance], ["near", "far"]);
  assert.ok(lrKeysOf(by(r.candidates, "10").signals).includes("distNear"));
  assert.ok(!r.candidates.some((c) => c.evidence!.some((e) => /distance from the pin/.test(e.signal))));
  assert.ok(["distNear", "distFar", "unitM2Fits", "reasonMatch"].every((k) => (TUNABLE as string[]).includes(k)));
  applyLrOverrides({ distNear: 2 });
  two();
  const fitted = await findListing({ ...PIN, areaM2: 98, floor: "3", yearBuilt: 1965 }, 10);
  assert.ok(by(fitted.candidates, "10").evidence!.some((e) => e.signal === "distance from the pin near" && e.lr === 2));
});

// ---------- compact output ----------
test("verbosity=compact: same candidates and order, no explanatory texts, a fraction of the size", async () => {
  two();
  const [a, b] = InMemoryTransport.createLinkedPair();
  await buildServer().connect(a);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(b);
  const args = { ...PIN, area_m2: 98, floor: "3", year_built: 1965 };
  const full = ((await client.callTool({ name: "find_listing_building", arguments: args })).content as { text: string }[])[0].text;
  two();
  const compact = ((await client.callTool({ name: "find_listing_building", arguments: { ...args, verbosity: "compact" } })).content as { text: string }[])[0].text;
  const f = JSON.parse(full), c = JSON.parse(compact);
  assert.ok(compact.length < full.length / 3, `${compact.length} vs ${full.length}`);
  assert.ok(!compact.includes("\n"));
  assert.deepEqual(c.candidates.map((x: { parcelRef: string }) => x.parcelRef), f.candidates.map((x: { parcelRef: string }) => x.parcelRef));
  for (const k of EXPLANATORY_KEYS) assert.equal(c[k], undefined, k);
  const top = c.candidates[0];
  assert.deepEqual([top.address, top.confidence, top.score, top.relativeShare], [f.candidates[0].address, f.candidates[0].confidence, f.candidates[0].bestScore, f.candidates[0].relativeShare]);
  assert.ok(top.facadePhoto && top.reasons.length && top.certificate.unitBuiltM2 === 98);
  assert.deepEqual([top.evidence, top.logOdds, top.matches, top.signals], [undefined, undefined, undefined, undefined]);
  assert.deepEqual(c.pagination, f.pagination); // what the caller needs to continue is untouched
  assert.deepEqual(c.coverage, f.coverage);
});

test("compact keeps warnings, anomalies and a leaked address; full output is unchanged", () => {
  const cand: CandidateBuilding = { number: "?", parcelRef: ref(1), bestScore: 10, matches: [], facadePhoto: "p", touristFlats: { count: 0 } };
  const r = { candidates: [cand], warnings: ["w"], note: "long", anomalies: [{ parcelRef: ref(2), kind: "undivided", why: "x", cadastreLink: "l", use: "1_residential" }], crossPortal: { leakedAddress: { address: "Carrer X 1" }, matches: [1, 2] }, enrichment: { a: 1 } };
  assert.deepEqual(compactResult(r), { candidates: [{ parcelRef: ref(1), score: 10, facadePhoto: "p" }], warnings: ["w"], anomalies: [{ parcelRef: ref(2), kind: "undivided", why: "x" }], crossPortal: { leakedAddress: { address: "Carrer X 1" } } });
  assert.deepEqual(compactCandidate({ ...cand, number: "12", touristFlats: { count: 3 } }), { address: "12", parcelRef: ref(1), score: 10, touristFlats: 3, facadePhoto: "p" });
  assert.equal(renderResult(r), JSON.stringify(r, null, 2));
});

// ---------- ground truth ----------
test("a verified listing is cleaned into a blind benchmark entry; the tool stores nothing", async () => {
  assert.deepEqual([hasHouseNumber("Carrer de Huelva 67, Barcelona"), hasHouseNumber("Carrer de Huelva 12B"), hasHouseNumber("Carrer de Huelva, Barcelona")], [true, true, false]);
  const e = normaliseListing({ id: " idealista-1 ", address: "Carrer de  Huelva 67, Barcelona", category: "second-hand", pin: { lat: 41.41, lon: 2.19, radiusM: 260 },
    facts: { areaM2: 106, floor: "3", certNumber: "2LRHVN0ZB", numberFrom: 60, lat: 41.4, street: "Carrer de Huelva 67", nonsense: 1, energyKwhM2: "" } });
  assert.deepEqual(e, { id: "idealista-1", category: "second-hand", address: "Carrer de Huelva 67, Barcelona", pin: { lat: 41.41, lon: 2.19, radiusM: 260 }, facts: { areaM2: 106, floor: "3", street: "Carrer de Huelva" } });
  assert.throws(() => normaliseListing({ id: "x", address: "Carrer de Huelva, Barcelona", facts: {} }), /needs a house number/);
  assert.throws(() => normaliseListing({ id: "x", facts: {} }), /true address/);
  assert.throws(() => normaliseListing({ id: "x", parcelRef: "123", facts: {} }), /14-character/);
  assert.equal(normaliseListing({ id: "x", parcelRef: "8022810df2882a0034TU", facts: {} }).parcelRef, "8022810DF2882A");
  const file = addListing(addListing({ description: "d", listings: [{ id: "b", address: "B 1", facts: {} }] }, e), { ...e, category: "changed" });
  assert.deepEqual(file.listings.map((l) => [l.id, l.category]), [["b", undefined], ["idealista-1", "changed"]]);
  assert.equal(file.description, "d");

  install({});
  const [a, b] = InMemoryTransport.createLinkedPair();
  await buildServer().connect(a);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(b);
  const res = await client.callTool({ name: "record_ground_truth", arguments: { id: "idealista-1", address: "Carrer de Huelva 67, Barcelona", facts: { areaM2: 106, certNumber: "X" } } });
  assert.deepEqual(JSON.parse((res.content as { text: string }[])[0].text).entry, { id: "idealista-1", address: "Carrer de Huelva 67, Barcelona", facts: { areaM2: 106 } });
  const bad = await client.callTool({ name: "record_ground_truth", arguments: { id: "y", address: "Carrer de Huelva", facts: {} } });
  assert.equal(bad.isError, true);
});

// ---------- live smoke checks (the pure half) ----------
test("smoke checks pass on today's shapes and name what broke otherwise", () => {
  const row = icaenRow({ data_entrada: "2026-10-01T00:00:00.000" });
  assert.equal(checkIcaen([row]).ok, true);
  assert.match(checkIcaen({ code: "query.soql.no-such-column", message: "No such column: data_entrada" }).detail, /No such column: data_entrada.*renamed/);
  const { data_entrada, ...old } = row;
  assert.match(checkIcaen([old]).detail, /columns missing from 1 rows: data_entrada/);
  assert.equal(checkIcaen([]).ok, false);

  assert.equal(checkBuildings(parseBuildingsGml(gml(feature(ref(1), 41.4, 2.1, 1965)))).ok, true);
  assert.match(checkBuildings(parseBuildingsGml(gml(feature(ref(1), 41.4, 2.1, 1965)).replace(/numberOfDwellings/g, "dwellingCount"))).detail, /mostly without dwellings/);
  assert.equal(checkBuildings([]).ok, false);

  const plots = parseParcelsGml(gml(plot(ref(1), 41.4, 2.1, 300)));
  assert.equal(checkParcels(plots, { lat: 41.4, lon: 2.1 }).ok, true);
  assert.match(checkParcels(plots.map((p) => ({ ...p, x: p.y, y: p.x })), { lat: 41.4, lon: 2.1 }).detail, /axis order/);

  const xml = new XMLParser({ ignoreAttributes: true, removeNSPrefix: true, parseTagValue: false });
  assert.equal(checkUnits(parseDnprc(xml.parse(dnprc(ref(1), "HUELVA", "10", flatsTo(3, 98)))), ref(1)).ok, true);
  assert.match(checkUnits(parseDnprc(xml.parse(dnprc(ref(1), "HUELVA", "10", flatsTo(3, 98)).replace(/<debi>.*?<\/debi>/g, ""))), ref(1)).detail, /none with use and m²/);
  assert.equal(checkUnits({ units: [], list: [], errors: ["43: x"] }, ref(1)).ok, false);

  assert.equal(checkAtom(`<a href="http://x/08/08900-BARCELONA/A.ES.SDGC.BU.08900.zip"/>`, "BU").ok, true);
  assert.equal(checkAtom(`<a href="http://x/A.ES.SDGC.BU.08900.zip"/>`, "CP").ok, false);
});
