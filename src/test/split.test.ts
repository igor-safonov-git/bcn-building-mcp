import test from "node:test";
import assert from "node:assert/strict";
import { splitCases } from "../scripts/split.js";
import { portalInRange, type BenchCase } from "../scripts/benchmark.js";

const mk = (n: number, category: string): BenchCase[] =>
  Array.from({ length: n }, (_, i) => ({ id: `${category}-${i}`, category, facts: {}, truth: { parcelRef: `${category}${i}` } }));

test("split: 70/30, stratified, deterministic whatever the input order", () => {
  const cases = [...mk(40, "a"), ...mk(20, "b"), ...mk(2, "c")];
  const one = splitCases(cases);
  assert.deepEqual(splitCases([...cases].reverse()), one);
  assert.equal(one.train.length + one.holdout.length, 62);
  assert.equal(one.holdout.filter((c) => c.category === "a").length, 12);
  assert.equal(one.holdout.filter((c) => c.category === "b").length, 6);
  assert.ok(Math.abs(one.holdout.length - 0.3 * 62) <= 1);
});

test("split: cases of one parcel stay together", () => {
  const cases = mk(30, "a").map((c, i) => ({ ...c, truth: { parcelRef: `p${Math.floor(i / 2)}` } }));
  const { train, holdout } = splitCases(cases);
  const held = new Set(holdout.map((c) => c.truth.parcelRef));
  assert.ok(train.every((c) => !held.has(c.truth.parcelRef)));
});

test("portalInRange: both numbers inside the geocoder's range", () => {
  assert.ok(portalInRange("Carrer de Calàbria 142-144, Barcelona", 142, 144));
  assert.ok(!portalInRange("Carrer de Manila 52, Barcelona", 46, 52));
  assert.ok(!portalInRange("Carrer de Sagués 11-15, Barcelona", 9, 13));
});
