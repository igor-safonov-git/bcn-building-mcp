import { test } from "node:test";
import assert from "node:assert/strict";
import { streetTokens, accentTolerant, floorCode, buildWhere, rank, ListingFacts } from "../findListing.js";
import { EnergyCert } from "../icaen.js";

test("street tokens", () => {
  assert.deepEqual(streetTokens("Carrer de Pallars"), ["PALLARS"]);
  assert.deepEqual(streetTokens("C/ de la Llacuna"), ["LLACUNA"]);
  assert.deepEqual(streetTokens("Avinguda Diagonal"), ["DIAGONAL"]);
  assert.deepEqual(streetTokens("Carrer de Còrsega"), ["CORSEGA"]);
  assert.equal(accentTolerant("CORSEGA"), "C_RS_G_");
});

test("floor codes", () => {
  assert.equal(floorCode("3º"), "3");
  assert.equal(floorCode("03"), "3");
  assert.equal(floorCode("Bajo"), "0");
  assert.equal(floorCode("BX"), "0");
  assert.equal(floorCode("Principal"), "PR");
  assert.equal(floorCode("Ático"), "AT");
  assert.equal(floorCode("tercero"), "3");
});

test("where clause", () => {
  const w = buildWhere({ street: "Carrer de Pallars", municipality: "Barcelona" });
  assert.equal(w, "upper(poblacio) like 'B_RC_L_N_' AND upper(adre_a) like '%P_LL_RS%'");
});

const cert = (o: Partial<EnergyCert>): EnergyCert => ({ use: "Habitatge", ...o });

test("ranking is deterministic and picks the right building", () => {
  const certs = [
    cert({ id: "1", address: "Carrer de Pallars 118", cadastralRef: "1111111DF3811A0001AA", floor: "03", areaM2: 70, yearBuilt: 1968, energyLetter: "E", energyKwhM2: 201.1 }),
    cert({ id: "2", address: "Carrer de Pallars 120", cadastralRef: "2222222DF3811A0007BB", floor: "03", areaM2: 69, yearBuilt: 1968, energyLetter: "E", energyKwhM2: 187.4 }),
    cert({ id: "3", address: "Carrer de Pallars 120", cadastralRef: "2222222DF3811A0003CC", floor: "01", areaM2: 69, yearBuilt: 1968, energyLetter: "E", energyKwhM2: 190.0 }),
    cert({ id: "4", address: "Carrer de Pallars 150", cadastralRef: "3333333DF3811A0001DD", floor: "03", areaM2: 120, yearBuilt: 2005, energyLetter: "C", energyKwhM2: 95 }),
  ];
  const f: ListingFacts = { street: "Pallars", municipality: "Barcelona", areaM2: 82, floor: "3", yearBuilt: 1968, energyLetter: "E", energyKwhM2: 187.4 };
  const a = rank(certs, f);
  const b = rank([...certs].reverse(), f);
  assert.deepEqual(a, b);
  assert.equal(a[0].number, "120");
  assert.equal(a[0].matches[0].cert.id, "2");
  assert.equal(a[a.length - 1].number, "150");
});

test("number range filter", () => {
  const certs = [cert({ id: "1", address: "X 10" }), cert({ id: "2", address: "X 50" })];
  const r = rank(certs, { street: "X", municipality: "Y", numberFrom: 40, numberTo: 60 });
  assert.deepEqual(r.map((b) => b.number), ["50"]);
});
