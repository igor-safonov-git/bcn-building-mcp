// R6-1: unit-list slots for the parcels closest to the pin, and the new-build / rehab retrieval bypass. All network stubbed.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { install, restoreFetch, world, feature, gml, adGml, dnprc, flatsTo } from "./fixtures.js";
import { findListing, CandidateBuilding, ListingFacts } from "../findListing.js";
import { pickFresh, roughParcel, Anomaly, NEAR_PIN_SLOTS } from "../listingRadius.js";
import { newOrRehab } from "../textClues.js";
import { setTransitData } from "../poi.js";

afterEach(() => { restoreFetch(); setTransitData([]); });

const ref = (i: number) => `60000${String(i).padStart(2, "0")}DF3850A`;
type C = Parameters<typeof pickFresh>[0][number];
const parcel = (key: string, distanceM: number, rough = 0, year?: number): C => ({ key, parcelRef: key, rough, feat: { parcelRef: key, distanceM, year } });
const order = (a: C, b: C) => b.rough - a.rough || a.key.localeCompare(b.key);
const keys = (cs: C[]) => cs.map((c) => c.key);
// 40 parcels beyond 65 m with a better rough score than the near ones
const far = (year?: number) => Array.from({ length: 40 }, (_, i) => parcel(`far${String(i).padStart(2, "0")}`, 100 + i, 10, year));
const near = (n: number) => Array.from({ length: n }, (_, i) => parcel(`near${String(i).padStart(2, "0")}`, 5 + i * 3));
const street = "Carrer de Mallorca";

test("near-pin quota: the closest parcels within 65 m come first, at most 14 and at most 45 % of K, with a street or new-build", () => {
  const fresh = [...far(), ...near(20).reverse(), parcel("edge", 65), parcel("out", 66)];
  for (const f of [{ street }, { newBuild: true }]) {
    const picked = keys(pickFresh(fresh, 36, f, order));
    assert.equal(picked.length, 36);
    assert.deepEqual(picked.slice(0, NEAR_PIN_SLOTS), keys(near(NEAR_PIN_SLOTS))); // by distance
    assert.equal(picked.filter((k) => k.startsWith("near")).length, NEAR_PIN_SLOTS);
  }
  assert.equal(keys(pickFresh(fresh, 10, { street }, order)).filter((k) => k.startsWith("near")).length, 4);
  assert.deepEqual(keys(pickFresh([...far(), parcel("out", 66), parcel("edge", 65)], 10, { street }, order)).slice(0, 1), ["edge"]);
});

test("near-pin quota: a coarse search (no street, not new-build / rehab) gets none", () => {
  const picked = keys(pickFresh([...far(), ...near(20)], 36, {}, order));
  assert.equal(picked.length, 36);
  assert.ok(picked.every((k) => k.startsWith("far")));
});

test("near-pin quota: a snapped pin gets none", () => {
  const picked = keys(pickFresh([...far(), ...near(5)], 20, { street }, order, true));
  assert.ok(picked.every((k) => k.startsWith("far")));
});

test("near-pin quota: exact-year parcels stay ahead for an ordinary listing, not for a new-build one", () => {
  const fresh = [...far(1965), ...near(20)];
  const ordinary = keys(pickFresh(fresh, 20, { yearBuilt: 1965, street }, order));
  assert.ok(ordinary.slice(0, 11).every((k) => k.startsWith("far")));
  assert.deepEqual(ordinary.slice(11), keys(near(9))); // the slots are reserved although exact-year parcels could fill all 20
  assert.deepEqual(keys(pickFresh(fresh, 20, { yearBuilt: 1965, newBuild: true }, order)).slice(0, 9), keys(near(9)));
});

test("near-pin quota: a known far-year parcel takes no slot in an ordinary listing, but does in a new-build one", () => {
  const fresh = [...far(1965), parcel("old", 10, 0, 1900)];
  assert.ok(!keys(pickFresh(fresh, 20, { yearBuilt: 1965, street }, order)).includes("old"));
  assert.equal(keys(pickFresh(fresh, 20, { yearBuilt: 1965, newBuild: true }, order))[0], "old");
});

test("new-build / rehab detection for retrieval: wording or a recent year; an explicit newBuild wins", () => {
  for (const description of ["Obra nueva", "Piso a estrenar", "Edificio rehabilitado", "Finca rehabilitada", "Rehabilitación integral", "Promoción de obra nueva"])
    assert.equal(newOrRehab({ description }), true, description);
  assert.equal(newOrRehab({ yearBuilt: 2023 }), true);
  assert.equal(newOrRehab({ yearBuilt: 2022, description: "Pendiente de rehabilitar" }), false);
  assert.equal(newOrRehab({ newBuild: false, yearBuilt: 2025, description: "a estrenar" }), false);
  assert.equal(roughParcel({ yearBuilt: 2024, floor: "5" }, { parcelRef: ref(1), year: 1900, dwellings: 2 }).drop, undefined);
});

test("new-build bypass: an other-use parcel is examined and ranked (and still listed); not for an ordinary listing", async () => {
  const world = () => install({
    bu: gml(feature(ref(1), 41.4002, 2.1, 1965), feature(ref(2), 41.4004, 2.1, 1900, 1, "4_1_office")),
    dnprc: {
      [ref(1)]: dnprc(ref(1), "HUELVA", "10", flatsTo(4, 60)),
      [ref(2)]: dnprc(ref(2), "HUELVA", "12", [{ floor: "00", m2: 900, use: "Oficinas" }]),
    },
  });
  const run = async (f: ListingFacts) =>
    (await findListing({ lat: 41.4, lon: 2.1, floor: "3", areaM2: 60, ...f }, 10)) as unknown as { candidates: CandidateBuilding[]; anomalies?: Anomaly[] };
  world();
  const r = await run({ description: "Edificio rehabilitado" });
  const c = r.candidates.find((x) => x.parcelRef === ref(2))!;
  assert.equal((c.cadastre as { examined: boolean }).examined, true);
  assert.equal(c.signals?.floorExists, "unknown");
  assert.ok(c.bestScore >= 0);
  assert.ok(r.anomalies!.some((a) => a.parcelRef === ref(2) && a.kind === "non_residential"));
  world();
  assert.ok(!(await run({})).candidates.some((x) => x.parcelRef === ref(2)));
});

test("street frontage: comes before closer off-street parcels, nearest entrance first", () => {
  const fresh = [...far(), ...near(20), parcel("streetB", 140), parcel("streetA", 200)];
  const frontage = new Map([["streetB", 90], ["streetA", 30], ["notFresh", 1]]);
  const picked = keys(pickFresh(fresh, 20, { street }, order, false, frontage));
  assert.deepEqual(picked.slice(0, 2), ["streetA", "streetB"]);
  assert.deepEqual(picked.slice(2, 10), keys(near(8))); // 45 % of the 18 slots left
  assert.equal(new Set(picked).size, 20);
  assert.deepEqual(keys(pickFresh(fresh, 1, { street }, order, false, frontage)), ["streetA"]);
  assert.deepEqual(keys(pickFresh(fresh, 2, { street }, order, true, frontage)), ["streetA", "streetB"]); // snapped pin
  assert.deepEqual(pickFresh(fresh, 20, { street }, order, false, new Map()), pickFresh(fresh, 20, { street }, order));
});

test("street frontage + year: exact, then within 5 years, then unknown; far years only for new-build or an energy hit", () => {
  const hit = { ...parcel("hit", 150, 0, 1900), b: { matches: [{ signals: { kwh: "exact" } }] } } as unknown as C;
  const fresh = [...far(1965), parcel("unknown", 90), parcel("drift", 100, 0, 1968), parcel("exact", 110, 0, 1965), parcel("old", 5, 0, 1900), hit];
  const frontage = new Map([["old", 1], ["unknown", 2], ["drift", 3], ["exact", 4], ["hit", 5]]);
  assert.deepEqual(keys(pickFresh(fresh, 4, { yearBuilt: 1965 }, order, false, frontage)), ["exact", "drift", "hit", "unknown"]);
  assert.ok(!keys(pickFresh(fresh, 30, { yearBuilt: 1965 }, order, false, frontage)).includes("old"));
  assert.deepEqual(keys(pickFresh(fresh, 3, { yearBuilt: 1965, newBuild: true }, order, false, frontage)), ["old", "unknown", "drift"]);
});

test("soft narrowing: with a named street, unused slots go beyond the description's places; without one they do not", async () => {
  const north = (m: number) => 41.4 + m / 111_320;
  const metres = [-140, -100, -20, 20, 100, 140];
  const unitCalls = () => world.calls.filter((u) => u.includes("Consulta_DNPRC")).map((u) => new URL(u).searchParams.get("RefCat")!);
  const run = async (street?: string, entrances: number[] = []) => {
    setTransitData({ v: 1, p: [["Verdaguer", "metro", north(150), 2.1]] });
    install({
      bu: gml(...metres.map((m, i) => feature(ref(i), north(m), 2.1, 1965))),
      ad: adGml(entrances.map((i) => ({ ref: ref(i), portal: String(i + 1), street: "CL MALLORCA", lat: north(metres[i]), lon: 2.1 }))),
      dnprc: Object.fromEntries(metres.map((_, i) => [ref(i), dnprc(ref(i), "MALLORCA", String(i + 1), flatsTo(6, 98))])),
    });
    return (await findListing({ lat: 41.4000001, lon: 2.1000001, description: "a 1 minuto del metro Verdaguer", street }, 10)) as unknown as
      { searchNarrowing: { parcelsAfter: number; fallback: boolean }; warnings: string[] };
  };
  await run();
  assert.deepEqual(unitCalls().sort(), [ref(3), ref(4), ref(5)]);
  const r = await run("Carrer de Mallorca", [0]);
  assert.equal(unitCalls()[0], ref(0)); // on the listed street, outside the anchor
  assert.deepEqual(unitCalls().sort(), metres.map((_, i) => ref(i)));
  assert.deepEqual([r.searchNarrowing.parcelsAfter, r.searchNarrowing.fallback], [3, false]);
  assert.ok(r.warnings.some((w) => /^3 of the parcels inspected lie outside/.test(w)));
});
