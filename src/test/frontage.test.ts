import { test } from "node:test";
import assert from "node:assert/strict";
import { frontageDistances, frontagePoints, FRONTAGE_POINTS } from "../listingRadius.js";
import type { AddressPoint } from "../cadastreAddress.js";

const at = (parcelRef: string, street: string, dLat: number) => ({ parcelRef, portal: "1", street, lat: 41.4 + dLat, lon: 2.17 }) as AddressPoint;

test("frontage distance: nearest entrance on the listed street only", () => {
  const d = frontageDistances([at("A", "CL MALLORCA", 0.001), at("A", "CL MALLORCA", 0.0005), at("A", "CL ARAGO", 0), at("B", "CL ARAGO", 0.0001)], "Carrer de Mallorca", 41.4, 2.17);
  assert.equal(d.size, 1);
  assert.ok(Math.abs(d.get("A")! - 56) <= 1);
});

test("frontage points fade with distance", () => {
  assert.equal(frontagePoints(0), FRONTAGE_POINTS);
  assert.ok(frontagePoints(60) < FRONTAGE_POINTS && frontagePoints(60) > frontagePoints(120));
  assert.equal(frontagePoints(300), 0);
});
