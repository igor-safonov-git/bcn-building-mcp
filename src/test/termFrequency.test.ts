import { test } from "node:test";
import assert from "node:assert/strict";
import { computeTf, tfScale, TF_CLAMP, TF_MIN_CERTS } from "../findListing.js";
import type { EnergyCert } from "../icaen.js";

const cert = (energyLetter: string, yearBuilt: number, areaM2: number) => ({ energyLetter, yearBuilt, areaM2 }) as EnergyCert;
// 40 certificates: letter E is common, B rare; most years 1960, a few 1910
const certs = [...Array.from({ length: 30 }, () => cert("E", 1960, 80)), ...Array.from({ length: 8 }, () => cert("D", 1970, 100)), ...Array.from({ length: 2 }, () => cert("B", 1910, 200))];

test("term frequency: a rare value is worth more than a common one, within the clamp", () => {
  const tf = computeTf(certs)!;
  assert.equal(tfScale(10, tf, "letter", "E"), 10); // the typical certificate keeps its points
  assert.equal(tfScale(10, tf, "letter", "B"), 10 * TF_CLAMP[1]);
  assert.ok(tfScale(10, tf, "year", 1970) > 10);
  assert.ok(tfScale(20, tf, "area", 200) > tfScale(20, tf, "area", 80));
});

test("term frequency: penalties and missing values are left alone", () => {
  const tf = computeTf(certs)!;
  assert.equal(tfScale(-10, tf, "letter", "B"), -10);
  assert.equal(tfScale(10, tf, "letter", undefined), 10);
  assert.equal(tfScale(10, undefined, "letter", "B"), 10);
});

test("term frequency: too few certificates give no statistics", () => {
  assert.equal(computeTf(certs.slice(0, TF_MIN_CERTS - 1)), undefined);
});
