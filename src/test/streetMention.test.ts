import { test } from "node:test";
import assert from "node:assert/strict";
import { namesStreet } from "../streetMention.js";

const names = (text: string, address: string) => namesStreet(text, [address]);

test("a street of the candidate written in the listing is found, whatever the spelling", () => {
  assert.ok(names("ubicada en la calle fluvià, en Sant Martí", "Carrer FLUVIA 12"));
  assert.ok(names("Inmueble situado en Calle Mare De Deu De Lorda", "Calle MARE DE DEU DE LORDA 96"));
  assert.ok(names("conocida Avenida Mistral", "Avinguda Mistral 28"));
  assert.ok(names("Vivienda en Calle Urgell", "Carrer COMPTE URGELL 56"));
  assert.ok(names("orientado a la Ronda del General Mitre", "Ronda General Mitre 191"));
  assert.ok(names("calle Via Julia", "Carrer Via Júlia 154"));
});

test("another kind of street with the same name, a neighbour, or the advertiser's office is not the address", () => {
  assert.ok(!names("a pie de Plaza Catalunya", "Rambla CATALUNYA 10"));
  assert.ok(!names("junto al Passeig de Sant Joan", "Passeig de Sant Joan 40"));
  assert.ok(!names("Domicilio profesional: av. Diagonal, 420, Barcelona", "Avinguda Diagonal 450"));
  assert.ok(!names("piso en el barrio de Sants", "Calle SANTS 323"));
  assert.ok(!names("calle Santaló", "Calle SANT 3"));
  assert.ok(!namesStreet(undefined, ["Carrer FLUVIA 12"]));
});

test("the house number counts only when it is the candidate's own and is a number of a house", () => {
  assert.equal(namesStreet("situado en calle estadella 42 en el Bon Pastor", ["Carrer ESTADELLA 42"]), "number");
  assert.equal(namesStreet("en la calle Estadella, nº 42", ["Carrer ESTADELLA 42"]), "number");
  assert.equal(namesStreet("situado en calle estadella 44", ["Carrer ESTADELLA 42"]), "street");
  assert.equal(namesStreet("en la calle Estadella, 42 m² útiles", ["Carrer ESTADELLA 42"]), "street");
  assert.equal(namesStreet("calle Estadella 3ª planta", ["Carrer ESTADELLA 3"]), "street");
});

test("an address without a street word: a name of two words or more, followed by the town or a number", () => {
  assert.ok(names("Inmueble situado en nou de la rambla de barcelona", "Carrer NOU DE LA RAMBLA 125"));
  assert.ok(!names("situado en el barrio de sant antoni de barcelona", "Carrer SANT ANTONI 3"));
  assert.ok(!names("ubicado en sants de barcelona", "Calle SANTS 323"));
  assert.ok(!names("situado en nou de la rambla y alrededores", "Carrer NOU DE LA RAMBLA 125"));
});
