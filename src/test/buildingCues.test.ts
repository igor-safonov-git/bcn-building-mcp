import { test } from "node:test";
import assert from "node:assert/strict";
import { analyseParcel } from "../listingRadius.js";
import type { CadastreUnit } from "../cadastre.js";

const units = (...floors: string[]) => floors.map((floor, i) => ({ ref: `r${i}`, floor, use: "Residencial", areaM2: 80 }) as CadastreUnit);

test("ático listing: a building with an attic floor scores above one without", () => {
  const f = { floor: "ático" };
  const withAttic = analyseParcel(units("01", "02", "AT"), f);
  const without = analyseParcel(units("01", "02", "03"), f);
  assert.ok(withAttic.points > 0 && without.points < 0);
  assert.equal(analyseParcel(units("01", "02", "AT"), { floor: "2" }).points, analyseParcel(units("01", "02", "03"), { floor: "2" }).points);
});
