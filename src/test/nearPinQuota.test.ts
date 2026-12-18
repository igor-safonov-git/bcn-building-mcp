// R6-1: unit-list slots for the parcels closest to the pin, and the new-build / rehab retrieval bypass. All network stubbed.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { install, restoreFetch, feature, gml, dnprc, flatsTo } from "./fixtures.js";
import { findListing, CandidateBuilding, ListingFacts } from "../findListing.js";
import { pickFresh, roughParcel, Anomaly, NEAR_PIN_SLOTS } from "../listingRadius.js";
import { newOrRehab } from "../textClues.js";

afterEach(restoreFetch);

const ref = (i: number) => `60000${String(i).padStart(2, "0")}DF3850A`;
type C = Parameters<typeof pickFresh>[0][number];
const parcel = (key: string, distanceM: number, rough = 0, year?: number): C => ({ key, parcelRef: key, rough, feat: { parcelRef: key, distanceM, year } });
const order = (a: C, b: C) => b.rough - a.rough || a.key.localeCompare(b.key);
const keys = (cs: C[]) => cs.map((c) => c.key);
// 40 parcels beyond 65 m with a better rough score than the near ones
const far = (year?: number) => Array.from({ length: 40 }, (_, i) => parcel(`far${String(i).padStart(2, "0")}`, 100 + i, 10, year));
const near = (n: number) => Array.from({ length: n }, (_, i) => parcel(`near${String(i).padStart(2, "0")}`, 5 + i * 3));

test("near-pin quota: the closest parcels within 65 m come first, at most 14 and at most 45 % of K", () => {
  const fresh = [...far(), ...near(20).reverse(), parcel("edge", 65), parcel("out", 66)];
  const picked = keys(pickFresh(fresh, 36, {}, order));
  assert.equal(picked.length, 36);
  assert.deepEqual(picked.slice(0, NEAR_PIN_SLOTS), keys(near(NEAR_PIN_SLOTS))); // by distance
  assert.equal(picked.filter((k) => k.startsWith("near")).length, NEAR_PIN_SLOTS);
  assert.equal(keys(pickFresh(fresh, 10, {}, order)).filter((k) => k.startsWith("near")).length, 4);
  assert.deepEqual(keys(pickFresh([...far(), parcel("out", 66), parcel("edge", 65)], 10, {}, order)).slice(0, 1), ["edge"]);
});

test("near-pin quota: a snapped pin gets none", () => {
  const picked = keys(pickFresh([...far(), ...near(5)], 20, {}, order, true));
  assert.ok(picked.every((k) => k.startsWith("far")));
});

test("near-pin quota: exact-year parcels stay ahead for an ordinary listing, not for a new-build one", () => {
  const fresh = [...far(1965), ...near(20)];
  const ordinary = keys(pickFresh(fresh, 20, { yearBuilt: 1965 }, order));
  assert.ok(ordinary.slice(0, 11).every((k) => k.startsWith("far")));
  assert.deepEqual(ordinary.slice(11), keys(near(9))); // the slots are reserved although exact-year parcels could fill all 20
  assert.deepEqual(keys(pickFresh(fresh, 20, { yearBuilt: 1965, newBuild: true }, order)).slice(0, 9), keys(near(9)));
});

test("near-pin quota: a known far-year parcel takes no slot in an ordinary listing, but does in a new-build one", () => {
  const fresh = [...far(1965), parcel("old", 10, 0, 1900)];
  assert.ok(!keys(pickFresh(fresh, 20, { yearBuilt: 1965 }, order)).includes("old"));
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
