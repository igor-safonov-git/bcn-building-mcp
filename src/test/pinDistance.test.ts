import { test } from "node:test";
import assert from "node:assert/strict";
import {
  pinPenalty, pinTierOf, PIN_FREE_M, PIN_FAR_M, PIN_COARSE_FREE_M, PIN_COARSE_FAR_M, PIN_FAR_POINTS,
} from "../listingRadius.js";

test("buildings within the usual pin error are not told apart by distance", () => {
  for (const d of [0, 30, 80, PIN_FREE_M]) assert.equal(pinPenalty(d), 0);
  assert.equal(pinPenalty(undefined), 0);
});

test("the penalty grows with distance beyond it and then stays", () => {
  assert.equal(pinPenalty((PIN_FREE_M + PIN_FAR_M) / 2), -PIN_FAR_POINTS / 2);
  assert.equal(pinPenalty(PIN_FAR_M), -PIN_FAR_POINTS);
  assert.equal(pinPenalty(290), -PIN_FAR_POINTS);
});

test("a snapped pin gives no distance penalty", () => {
  assert.equal(pinPenalty(170, true), 0);
});

test("the tier follows the pin's quality and whether the listing names a street", () => {
  const pin = { quality: "exact", snappedLikely: false } as const;
  assert.equal(pinTierOf(pin, "Carrer de Mallorca"), "exact");
  assert.equal(pinTierOf(pin, undefined), "coarse");
  assert.equal(pinTierOf({ quality: "approximate", snappedLikely: false }, "Carrer de Mallorca"), "coarse");
  assert.equal(pinTierOf({ quality: "street_centroid", snappedLikely: true }, "Carrer de Mallorca"), "none");
  assert.equal(pinPenalty(250, false, "none"), 0);
});

test("a coarse pin gets a later curve with the same full size", () => {
  assert.equal(pinPenalty(PIN_COARSE_FREE_M, false, "coarse"), 0);
  assert.equal(pinPenalty((PIN_COARSE_FREE_M + PIN_COARSE_FAR_M) / 2, false, "coarse"), -PIN_FAR_POINTS / 2);
  assert.equal(pinPenalty(PIN_COARSE_FAR_M, false, "coarse"), -PIN_FAR_POINTS);
  for (let d = 0; d <= 250; d++) assert.ok(pinPenalty(d, false, "coarse") >= pinPenalty(d, false, "exact"), `${d} m`);
});

test("the curve is monotonic, has no jumps and starts and ends flat", () => {
  for (const [tier, from, to] of [["exact", PIN_FREE_M, PIN_FAR_M], ["coarse", PIN_COARSE_FREE_M, PIN_COARSE_FAR_M]] as const) {
    const at = (d: number) => pinPenalty(d, false, tier);
    for (let d = 1; d <= 250; d++) {
      const step = at(d - 1) - at(d);
      assert.ok(step >= 0 && step <= 0.6, `${tier} ${d} m: step ${step}`);
    }
    assert.ok(-at(from + 5) <= 0.5, `${tier}: gentle start`);
    assert.ok(at(to - 5) + PIN_FAR_POINTS <= 0.5, `${tier}: gentle end`);
  }
});
