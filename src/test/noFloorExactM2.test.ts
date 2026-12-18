import { test } from "node:test";
import assert from "node:assert/strict";
import { analyseParcel, EXACT_M2_POINTS } from "../listingRadius.js";

const units = [1, 2, 3].map((n) => ({ ref: `R${n}`, floor: `0${n}`, use: "Residencial", areaM2: 149 }));

test("without a floor in the listing, a flat with exactly the listed built m² anywhere in the building counts", () => {
  assert.equal(analyseParcel(units, { areaM2: 149 }).points, EXACT_M2_POINTS);
  assert.equal(analyseParcel(units, { areaM2: 143 }).points, 0);
  assert.equal(analyseParcel(units, { areaM2: 149, areaType: "useful" }).points, 0);
});
