import { test } from "node:test";
import assert from "node:assert/strict";
import { pinKindFor } from "../portalMetadata.js";
import { pinKindFromMetadata, toFacts } from "../mcp.js";
import {
  exactPinDistance, exactPinPoints, pickFresh, EXACT_PIN_POINTS, EXACT_PIN_NEAR_M,
  jitteredPinPoints, JITTER_NEAR_M, JITTER_NEAR_POINTS, JITTER_FREE_M, JITTER_FAR_M, JITTER_FAR_POINTS,
} from "../listingRadius.js";

test("Habitaclia: a long coordinate is a moved pin, a short one sits at the address", () => {
  assert.equal(pinKindFor("habitaclia", 41.4257401896294, 2.179290426742341), "jittered");
  assert.equal(pinKindFor("Habitaclia", 41.4041824, 2.1176852), "exact");
});

test("Idealista: the pin is at the address only when the address is shown; other portals are unknown", () => {
  assert.equal(pinKindFor("idealista", 41.4041824, 2.1176852, true), "exact");
  assert.equal(pinKindFor("idealista", 41.4041824, 2.1176852), undefined);
  assert.equal(pinKindFor("pisos.com", 41.4041824, 2.1176852, true), undefined);
  assert.equal(pinKindFor(undefined, 41.4, 2.1), undefined);
});

const box = { south: 41.4, north: 41.4006, west: 2.17, east: 2.1706 };

test("an exact pin inside a big footprint is at that building although its centre is far", () => {
  const inside = exactPinDistance(41.40005, 2.17005, { envelope: box, distanceM: 40 })!;
  assert.ok(inside <= 6);
  assert.ok(exactPinPoints(inside) > 0.8 * EXACT_PIN_POINTS);
  assert.equal(exactPinDistance(41.40005, 2.17005, { distanceM: 40 }), 40);
  assert.equal(exactPinDistance(41.40005, 2.17005, {}), undefined);
});

test("a building across the street from an exact pin gets almost nothing", () => {
  const across = exactPinDistance(41.4003, 2.1711, { envelope: box, distanceM: 70 })!;
  assert.ok(across > 40);
  assert.ok(exactPinPoints(across) < 1);
});

test("with an exact pin the parcels at the pin are read first, whatever their year", () => {
  const cand = (key: string, distanceM: number, year: number) => ({ key, parcelRef: key, rough: 0, feat: { parcelRef: key, distanceM, year } });
  const fresh = [cand("FAR-RIGHT-YEAR", 120, 1970), cand("AT-PIN-OTHER-YEAR", 5, 1900), cand("NEAR-RIGHT-YEAR", EXACT_PIN_NEAR_M + 20, 1970)];
  const order = (a: { key: string }, b: { key: string }) => a.key.localeCompare(b.key);
  const facts = { lat: 41.4, lon: 2.17, yearBuilt: 1970 };
  const picked = pickFresh(fresh as never, 2, { ...facts, pinKind: "exact" }, order as never);
  assert.equal(picked[0].key, "AT-PIN-OTHER-YEAR");
  const plain = pickFresh(fresh as never, 2, facts, order as never);
  assert.ok(!plain.some((c) => c.key === "AT-PIN-OTHER-YEAR"));
});

test("a jittered pin: the building is not at the pin, usually 20-100 m away, seldom further", () => {
  assert.ok(jitteredPinPoints(3) <= -0.8 * JITTER_NEAR_POINTS);
  for (const d of [JITTER_NEAR_M * 1.4, 35, JITTER_FREE_M]) assert.equal(jitteredPinPoints(d), 0);
  assert.ok(jitteredPinPoints(90) < 0 && jitteredPinPoints(90) > -JITTER_FAR_POINTS);
  assert.equal(jitteredPinPoints(JITTER_FAR_M), -JITTER_FAR_POINTS);
  assert.equal(jitteredPinPoints(400), -JITTER_FAR_POINTS);
  assert.equal(jitteredPinPoints(undefined), 0);
});

test("MCP: the pin kind is read from the page data only where a rounded coordinate cannot mislead", () => {
  assert.equal(pinKindFromMetadata({ portal: "habitaclia" }, 41.4257401896294, 2.179290426742341), "jittered");
  assert.equal(pinKindFromMetadata({ portal: "habitaclia" }, 41.425740, 2.179290), undefined);
  assert.equal(pinKindFromMetadata({ portal: "idealista", showAddress: true }, 41.4041824, 2.1176852), "exact");
  assert.equal(pinKindFromMetadata({ portal: "idealista", showAddress: false }, 41.4041824, 2.1176852), undefined);
  assert.equal(pinKindFromMetadata(undefined, 41.4, 2.1), undefined);
  assert.equal(toFacts({ lat: 41.4, lon: 2.1, pin_kind: "exact", portal_metadata: { portal: "habitaclia" } } as never).pinKind, "exact");
});

test("Fotocasa: a pin with the address shown is exact, an approximate one is unknown", () => {
  assert.equal(pinKindFor("fotocasa", 41.38, 2.17, true), "exact");
  assert.equal(pinKindFor("fotocasa", 41.38, 2.17, false), undefined);
});

test("exact pin: the entrance bonus is full at the door and gone 25 m away", async () => {
  const { exactEntrancePoints, EXACT_ENTRANCE_POINTS } = await import("../listingRadius.js");
  assert.equal(exactEntrancePoints(0), EXACT_ENTRANCE_POINTS);
  assert.ok(exactEntrancePoints(4) > exactEntrancePoints(12));
  assert.ok(exactEntrancePoints(25) < 2);
});
