import { test } from "node:test";
import assert from "node:assert/strict";
import { detectPlaceholderEnergy } from "../energy.js";

test("a CO₂ figure above half the kWh figure is ignored, the kWh figure is kept", () => {
  assert.deepEqual(Object.keys(detectPlaceholderEnergy(47, 224)!).sort(), ["co2_kg_m2", "reason"]);
  assert.equal(detectPlaceholderEnergy(110, 110)!.co2_kg_m2, 110);
  assert.equal(detectPlaceholderEnergy(240, 42), undefined);
});
