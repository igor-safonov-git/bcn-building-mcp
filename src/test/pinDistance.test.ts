import { test } from "node:test";
import assert from "node:assert/strict";
import { pinPenalty, PIN_FREE_M, PIN_FAR_M, PIN_FAR_POINTS } from "../listingRadius.js";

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
