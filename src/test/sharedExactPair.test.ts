import { test } from "node:test";
import assert from "node:assert/strict";
import { rank, computeRarity, applyRarity, capSharedExactPair, type ListingFacts } from "../findListing.js";
import type { EnergyCert } from "../icaen.js";

const cert = (ref: string, n: number, energyKwhM2 = 123.4, co2KgM2 = 25.6) =>
  ({ id: `c${n}`, cadastralRef: `${ref}0001AA`, address: `Carrer Fals ${n}`, energyKwhM2, co2KgM2 }) as EnergyCert;
const f: ListingFacts = { energyKwhM2: 123.4, co2KgM2: 25.6 };
const run = (certs: EnergyCert[]) => capSharedExactPair(applyRarity(rank(certs, f), computeRarity(certs, f, "test")), certs, f);

test("an exact kWh+CO₂ pair held by one building stays high", () => {
  const out = run([cert("1111111DF3811A", 1), cert("2222222DF3811A", 2, 200, 40)]);
  assert.equal(out[0].confidence, "high");
});

test("two buildings with the same exact pair are both capped at medium", () => {
  const out = run([cert("1111111DF3811A", 1), cert("2222222DF3811A", 2)]);
  assert.deepEqual(out.map((b) => b.confidence), ["medium", "medium"]);
  assert.match(out[0].confidenceWhy!, /2 buildings/);
});

test("a second certificate of the same building does not count as another building", () => {
  const out = run([cert("1111111DF3811A", 1), { ...cert("1111111DF3811A", 1), id: "c9" }]);
  assert.equal(out[0].confidence, "high");
});

test("whole-number listing figures: a building under one unit away shares the pair", () => {
  const whole: ListingFacts = { energyKwhM2: 123, co2KgM2: 25 };
  const certs = [cert("1111111DF3811A", 1, 123.02, 24.98), cert("2222222DF3811A", 2, 123.04, 25.07)];
  const out = capSharedExactPair(rank(certs, whole), certs, whole);
  assert.equal(out.find((b) => b.parcelRef === "1111111DF3811A")!.confidence, "medium");
});
