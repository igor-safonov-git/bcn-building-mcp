import { test } from "node:test";
import assert from "node:assert/strict";
import { analyseParcel } from "../listingRadius.js";
import type { CadastreUnit } from "../cadastre.js";

const flat = (floor: string, areaM2: number): CadastreUnit => ({ ref: `R${floor}${areaM2}`, floor, use: "Residencial", areaM2 });
const regia = ["EN", "PR", "01", "02", "03", "04"].map((f) => flat(f, 120));

test("a listed floor one or two above the Cadastre's top number is the real storey of a building with entresuelo / principal", () => {
  const an = analyseParcel(regia, { areaM2: 118, floor: "5" });
  assert.notEqual(an.floorExists, "no");
  assert.equal(an.m2OnFloor, "fits");
  assert.ok(an.points > 0);
  assert.notEqual(analyseParcel(regia, { areaM2: 118, floor: "6" }).floorExists, "no");
});

test("a floor beyond the real storeys is still missing", () => {
  const an = analyseParcel(regia, { areaM2: 118, floor: "8" });
  assert.equal(an.floorExists, "no");
  assert.ok(an.points < 0);
});

test("without lower levels the Cadastre numbers are the storeys: one above the top is missing", () => {
  const plain = ["01", "02", "03"].map((f) => flat(f, 80));
  assert.equal(analyseParcel(plain, { areaM2: 80, floor: "4" }).floorExists, "no");
  assert.equal(analyseParcel(plain, { areaM2: 80, floor: "3" }).floorExists, "yes");
});
