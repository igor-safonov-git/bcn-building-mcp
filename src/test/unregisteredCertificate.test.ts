import { test } from "node:test";
import assert from "node:assert/strict";
import { unregisteredCertificate } from "../listingRadius.js";
import { scoreCert } from "../findListing.js";

const facts = { energyKwhM2: 192, co2KgM2: 34, energyLetter: "E" };

test("one agreeing certificate (±2 %, or the listed whole number with decimals dropped) means the listing's may be registered", () => {
  assert.equal(unregisteredCertificate(facts, [{ energyKwhM2: 90, co2KgM2: 12 }, { energyKwhM2: 192.51, co2KgM2: 34.9 }]), false);
  assert.equal(unregisteredCertificate(facts, [{ energyKwhM2: 194, co2KgM2: 34 }]), false);
});

test("no certificate agreeing on both figures means it is not registered here; nothing to judge without figures or certificates", () => {
  assert.equal(unregisteredCertificate(facts, [{ energyKwhM2: 192, co2KgM2: 41 }, { energyKwhM2: 141, co2KgM2: 34 }]), true);
  assert.equal(unregisteredCertificate({ energyLetter: "E" }, [{ energyKwhM2: 1 }]), false);
  assert.equal(unregisteredCertificate(facts, []), false);
});

test("an unregistered listing certificate: differences cost nothing but are still reported, matches still count", () => {
  const cert = { energyKwhM2: 192, co2KgM2: 41, energyLetter: "G" } as Parameters<typeof scoreCert>[0];
  const plain = scoreCert(cert, facts);
  const spared = scoreCert(cert, { ...facts, unregisteredEnergy: true });
  assert.equal(spared.score - plain.score, 15);
  assert.deepEqual(spared.signals, plain.signals);
});
