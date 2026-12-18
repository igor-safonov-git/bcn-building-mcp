// R6-3: the static Barcelona building index, its use in radius mode and the cheap pre-fetch ranking. All network stubbed.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { install, restoreFetch, world, gml, dnprc, flatsTo } from "./fixtures.js";
import { setParcelsSummaryData, parcelsSummaryLoaded, queryParcelsSummary, ParcelRow } from "../parcelsSummary.js";
import { setBarriData, findBarri, insideBarcelona } from "../barris.js";
import { findListing, CandidateBuilding } from "../findListing.js";
import { cheapPoints, CHEAP_BARRI_POINTS, CHEAP_FLOOR_POINTS } from "../listingRadius.js";
import { bboxAround } from "../geo.js";

afterEach(() => { restoreFetch(); setParcelsSummaryData(undefined); setBarriData(undefined); });

const ref = (i: number) => `70000${String(i).padStart(2, "0")}DF3850A`;
const row = (i: number, lat: number, lon: number, floors = 6, year = 1965): ParcelRow =>
  [ref(i), Math.round(lat * 1e6), Math.round(lon * 1e6), 80, 100, year, floors, 12, 1200, 0];
const load = (rows: ParcelRow[]) =>
  setParcelsSummaryData({ v: 1, bounds: { south: 41.3, west: 2.05, north: 41.5, east: 2.25 }, uses: ["1_residential"], p: [...rows].sort((a, b) => a[1] - b[1]) });
/** One square barri around (41.4, 2.1), half-side `d` degrees. */
const city = (d = 0.02) =>
  setBarriData({ barris: [{ name: "Test", rings: [[[2.1 - d, 41.4 - d], [2.1 + d, 41.4 - d], [2.1 + d, 41.4 + d], [2.1 - d, 41.4 + d], [2.1 - d, 41.4 - d]]] }] });

test("summary query: intersecting buildings only, decoded; unknown values left out", () => {
  assert.equal(parcelsSummaryLoaded(), false);
  assert.equal(queryParcelsSummary(bboxAround(41.4, 2.1, 100)), undefined);
  load([row(1, 41.4, 2.1), [ref(2), 41400500, 2100000, 80, 100, 0, 0, 0, 0, -1], row(3, 41.41, 2.1), row(4, 41.4, 2.11), row(5, 41.39, 2.1)]);
  assert.equal(parcelsSummaryLoaded(), true);
  const got = queryParcelsSummary(bboxAround(41.4, 2.1, 100))!;
  assert.deepEqual(got.map((p) => p.parcelRef), [ref(1), ref(2)]);
  assert.deepEqual(got[0], {
    parcelRef: ref(1), year: 1965, dwellings: 12, grossAreaM2: 1200, use: "1_residential",
    envelope: { south: 41.39992, west: 2.0999, north: 41.40008, east: 2.1001 }, lat: 41.4, lon: 2.1, floorsAboveGround: 6,
  });
  for (const k of ["year", "dwellings", "grossAreaM2", "use", "floorsAboveGround"] as const) assert.equal(got[1][k], undefined, k);
  assert.notEqual(queryParcelsSummary(bboxAround(41.4, 2.1, 100))![0], got[0]); // the search mutates them
});

test("summary query: a building whose centre is outside the box but whose envelope reaches in; bounds; bad data", () => {
  load([[ref(1), 41401000, 2100000, 1500, 100, 1965, 6, 12, 1200, 0]]);
  assert.equal(queryParcelsSummary({ south: 41.399, west: 2.099, north: 41.4, east: 2.101 })!.length, 1);
  assert.equal(queryParcelsSummary(bboxAround(41.6, 2.1, 100)), undefined);
  assert.equal(queryParcelsSummary(bboxAround(41.4999, 2.1, 100)), undefined); // sticks out of the indexed rectangle
  setParcelsSummaryData({ v: 2 });
  assert.equal(parcelsSummaryLoaded(), false);
});

test("inside Barcelona: the whole circle, not just the pin", () => {
  assert.equal(insideBarcelona(41.4, 2.1, 150), false); // no outlines loaded
  city();
  assert.equal(insideBarcelona(41.4, 2.1, 150), true);
  assert.equal(insideBarcelona(41.4199, 2.1, 150), false);
});

test("radius search: the summary replaces the Cadastre map; across the city border the live map is asked", async () => {
  const wfs = () => world.calls.filter((u) => u.includes("wfsBU")).length;
  const run = async () => {
    install({ bu: gml(), dnprc: { [ref(1)]: dnprc(ref(1), "HUELVA", "10", flatsTo(5, 60)) } });
    return (await findListing({ lat: 41.4, lon: 2.1, floor: "5", areaM2: 60 }, 10)) as unknown as
      { candidates: CandidateBuilding[]; parcelsRoughFiltered: number };
  };
  load([row(1, 41.4002, 2.1, 7), row(2, 41.4004, 2.1, 2)]);
  city();
  const r = await run();
  assert.equal(wfs(), 0);
  assert.equal(r.parcelsRoughFiltered, 1); // two floors cannot hold floor 5
  assert.equal((r.candidates.find((c) => c.parcelRef === ref(1))!.cadastre as { floorsAboveGround: number }).floorsAboveGround, 7);
  city(0.001); // the 150 m circle now leaves the city
  await run();
  assert.ok(wfs() > 0);
});

test("cheap ranking points: barri, pin distance, floors, flat size", () => {
  city();
  const barri = findBarri("Test");
  const p = { parcelRef: ref(1), lat: 41.4, lon: 2.1, distanceM: 20 };
  assert.ok(cheapPoints({}, p) > cheapPoints({}, { ...p, distanceM: 140 }));
  assert.equal(cheapPoints({}, p, { snappedPin: true }), 0);
  assert.equal(cheapPoints({}, p, { barri, snappedPin: true }), CHEAP_BARRI_POINTS);
  assert.equal(cheapPoints({}, { ...p, lat: 41.5 }, { barri, snappedPin: true }), 0);
  assert.equal(cheapPoints({ floor: "4" }, { ...p, floorsAboveGround: 6 }, { snappedPin: true }), CHEAP_FLOOR_POINTS);
  assert.equal(cheapPoints({ floor: "4" }, { ...p, floorsAboveGround: 3 }, { snappedPin: true }), 0);
  const size = (gross: number) => cheapPoints({ areaM2: 80 }, { ...p, dwellings: 10, grossAreaM2: gross }, { snappedPin: true });
  assert.ok(size(960) > size(1400) && size(1400) > size(3000));
  assert.equal(size(3000), 0);
});
