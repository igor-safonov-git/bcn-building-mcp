import { test } from "node:test";
import assert from "node:assert/strict";
import { scoreCert } from "../findListing.js";

const cert = { energyKwhM2: 192.51, co2KgM2: 34.9 } as Parameters<typeof scoreCert>[0];

test("a certificate under one unit from a whole-number listing figure is not penalised", () => {
  const s = scoreCert(cert, { energyKwhM2: 180, co2KgM2: 34 });
  assert.equal(s.signals.co2, "miss"); // still reported, and no points for it
  assert.equal(s.score, -10); // the kWh penalty only
});

test("a listing figure with decimals was not truncated: the same difference costs points", () => {
  assert.equal(scoreCert(cert, { co2KgM2: 34.1 }).score, -5);
});
