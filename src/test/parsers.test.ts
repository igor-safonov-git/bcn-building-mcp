// Offline parser tests with sample payloads shaped like the documented responses.
// Run: npm test. For live checks use scripts in README ("Smoke test").
import { test } from "node:test";
import assert from "node:assert/strict";
import { XMLParser } from "fast-xml-parser";
import { parseDnprc, parseRccoor, parseErrors } from "../cadastre.js";
import { mapRow, summarise } from "../icaen.js";
import { parseGeocoder } from "../geocode.js";
import { eraFor } from "../eras.js";

const xml = new XMLParser({ ignoreAttributes: true, removeNSPrefix: true, parseTagValue: false });

test("DNPRC single property", () => {
  const doc = xml.parse(`<consulta_dnp xmlns="http://www.catastro.meh.es/"><control><cudnp>1</cudnp></control>
  <bico><bi><idbi><cn>UR</cn><rc><pc1>2749704</pc1><pc2>YJ0624N</pc2><car>0001</car><cc1>D</cc1><cc2>I</cc2></rc></idbi>
  <ldt>CL PALLARS 120 Es:1 Pl:03 Pt:02 08018 BARCELONA (BARCELONA)</ldt>
  <debi><luso>Residencial</luso><sfc>78</sfc><ant>1968</ant></debi></bi></bico></consulta_dnp>`);
  const r = parseDnprc(doc);
  assert.equal(r.units.length, 1);
  assert.equal(r.units[0].ref, "2749704YJ0624N0001DI");
  assert.equal(r.units[0].yearBuilt, 1968);
  assert.equal(r.units[0].areaM2, 78);
});

test("DNPRC parcel with list of units", () => {
  const doc = xml.parse(`<consulta_dnp><control><cudnp>2</cudnp></control><lrcdnp>
  <rcdnp><rc><pc1>2749704</pc1><pc2>YJ0624N</pc2><car>0001</car><cc1>D</cc1><cc2>I</cc2></rc></rcdnp>
  <rcdnp><rc><pc1>2749704</pc1><pc2>YJ0624N</pc2><car>0002</car><cc1>F</cc1><cc2>O</cc2></rc></rcdnp>
  </lrcdnp></consulta_dnp>`);
  const r = parseDnprc(doc);
  assert.deepEqual(r.list.map((u) => u.ref), ["2749704YJ0624N0001DI", "2749704YJ0624N0002FO"]);
});

test("RCCOOR and errors", () => {
  const ok = xml.parse(`<consulta_coordenadas><coordenadas><coord><pc><pc1>2749704</pc1><pc2>YJ0624N</pc2></pc></coord></coordenadas></consulta_coordenadas>`);
  assert.equal(parseRccoor(ok), "2749704YJ0624N");
  const bad = xml.parse(`<consulta_dnp><lerr><err><cod>5</cod><des>NO EXISTE NINGUN INMUEBLE</des></err></lerr></consulta_dnp>`);
  assert.deepEqual(parseErrors(bad), ["5: NO EXISTE NINGUN INMUEBLE"]);
});

test("ICAEN row mapping + summary", () => {
  const rows = [
    { num_cas: "1", adre_a: "Carrer de Pallars", numero: "120", referencia_cadastral: "2749704YJ0624N0001DI", any_construccio: "1968", qualificaci_de_consum_d: "E", informe_ins_tecnica_edifici: "ITE-123" },
    { num_cas: "2", qualificaci_de_consum_d: "G" },
    { num_cas: "3", qualificaci_de_consum_d: "E" },
  ].map(mapRow);
  assert.equal(rows[0].yearBuilt, 1968);
  const s = summarise(rows);
  assert.equal(s.medianLetter, "E");
  assert.deepEqual(s.letterDistribution, { E: 2, G: 1 });
  assert.deepEqual(s.iteCertificateCodes, ["ITE-123"]);
});

test("geocoder parse", () => {
  const g = parseGeocoder({ features: [{ geometry: { coordinates: [2.199, 41.401] }, properties: { etiqueta: "Carrer de Pallars 120, Barcelona", municipi: "Barcelona" } }] });
  assert.equal(g?.lat, 41.401);
  assert.equal(g?.municipality, "Barcelona");
});

test("eras", () => {
  assert.equal(eraFor(1968, 2026).severity, "red");
  assert.equal(eraFor(1940, 2026).severity, "amber");
  assert.equal(eraFor(2015, 2026).severity, "green");
  assert.match(eraFor(1970, 2026).checks[0], /45\+/);
});
