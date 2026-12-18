import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { setBarriData, findBarri, metresOutside } from "../barris.js";

setBarriData(JSON.parse(gunzipSync(readFileSync(new URL("../../public-data/barris.json.gz", import.meta.url))).toString("utf8")));

test("portal spellings find the official barri; other text does not", () => {
  assert.equal(findBarri("El Putget i el Farró")?.name, "el Putxet i el Farró");
  assert.equal(findBarri("Sant Pere, Sta. Caterina i la Ribera")?.name, "Sant Pere, Santa Caterina i la Ribera");
  assert.equal(findBarri("Sant Gervasi- Galvany")?.name, "Sant Gervasi - Galvany");
  assert.equal(findBarri("El Poble Sec - Parc de Montjuïc")?.name, "el Poble-sec");
  assert.equal(findBarri("Eixample"), undefined);
  assert.equal(findBarri(undefined), undefined);
});

test("a point inside is 0 m outside, a far one is measured to the edge", () => {
  const gracia = findBarri("la Vila de Gràcia")!;
  assert.equal(metresOutside(gracia, 41.4036, 2.1565), 0); // Plaça de la Vila de Gràcia area
  assert.ok(metresOutside(gracia, 41.3797, 2.1765) > 1000); // Barri Gòtic
});
