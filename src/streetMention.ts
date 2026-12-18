// Does the listing text name the street a candidate building stands on? Agencies hide the house number but often write
// "piso en la calle Nàpols". The match runs from the candidate's own registered street names into the text (not by guessing
// names in the text), so lower-case and unaccented spellings are found and nothing but a real street of a candidate can match.
import { deaccent } from "./findListing.js";

const GENERIC = String.raw`carrer|calle|c\/|cl\.`;
/** Street types that are part of which street is meant: a plaza and a rambla may share a name. */
const TYPES: [RegExp, string][] = [
  [/^(avinguda|avenida|avda|av)$/, String.raw`avinguda|avenida|avda\.?|av\.`],
  [/^(passeig|paseo|pg|ps)$/, String.raw`passeig|paseo|pg\.|pº`],
  [/^(placa|plaza|pl|pz)$/, String.raw`placa|plaza|pza\.|pl\.`],
  [/^(rambla|rbla)$/, "rambla"],
  [/^(ronda|rda)$/, "ronda"],
  [/^(travessera|travesera|trav)$/, "travessera|travesera"],
  [/^(passatge|pasaje|ptge|psje)$/, String.raw`passatge|pasaje|ptge\.`],
  [/^via$/, String.raw`gran via|via`],
];
const FILLER = String.raw`(?:(?:de la|de les|de los|de las|del|dels|de|la|les|el|els|i|y)\s+|d'\s*|l'\s*)`;
const FILLERS = new Set(["de", "del", "dels", "la", "les", "los", "las", "el", "els", "i", "y", "d", "l"]);
/** Words of a registered name that people routinely leave out ("Comte d'Urgell" is "calle Urgell"). */
const OPTIONAL = new Set(["comte", "compte", "conde", "gran", "general", "doctor", "dr", "marques", "mossen"]);
/**
 * Words just before a mention that say it is not the flat's address: a neighbour ("junto al Passeig de Sant Joan"), or the
 * advertiser's own office ("Domicilio profesional: av. Diagonal 420").
 */
const NOT_THE_ADDRESS = /\b(cerca|junto|al lado|a pocos|a unos|a escasos|a solo|a tan solo|proxim[oa]s? a|minutos|pasos|prop d|a prop|al costat|near|next to|close to|steps from|domicilio (profesional|social|fiscal)|oficinas?|agencia|despacho|visitanos)\b[^.;]{0,30}$/;

const clean = (s: string) => deaccent(s).toLowerCase().replace(/[’`´]/g, "'").replace(/·/g, "").replace(/\s+/g, " ");

/** The pattern that finds one registered address ("Carrer NOU DE LA RAMBLA 125") in cleaned listing text. Pure. */
function pattern(address: string): RegExp | undefined {
  let words = clean(address).replace(/[\s,]+\d+\s*[a-z]?\s*$/, "").replace(/[.,]/g, " ").replace(/'/g, "' ").split(" ").filter(Boolean).map((w) => w.replace(/'$/, ""));
  if (/^(carrer|calle|c\/|cl)$/.test(words[0] ?? "")) words = words.slice(1);
  const type = TYPES.find(([re]) => re.test(words[0] ?? ""));
  if (type) words = words.slice(1);
  const core = words.filter((w) => !FILLERS.has(w));
  if (!core.length || core.join("").length < 4) return undefined;
  const body = core.map((w, i) => {
    const token = w.replace(/[^a-z0-9]/g, "") + (i < core.length - 1 ? String.raw`(?:\s+|-)` : "");
    return OPTIONAL.has(w) && core.length > 1 ? `(?:${token}${FILLER}*)?` : `${token}${i < core.length - 1 ? `${FILLER}*` : ""}`;
  }).join("");
  const own = type ? `|${type[1]}` : "";
  // "Inmueble situado en nou de la rambla de Barcelona": no street word. Only for names of two words or more (one word is as
  // likely a district), and only when the town or a house number follows.
  const bare = core.length > 1 && !type ? String.raw`|(?<=\b(?:situad|ubicad)[oa] en )${body}(?= de barcelona|,? \d)` : "";
  return new RegExp(String.raw`(?<![a-z])(?:(?:(?:${GENERIC}${own})\s*${FILLER}*){1,2}${body}(?![a-z0-9])${bare})`, "g");
}

/** A house number written straight after a street name: ", 42", " n.º 42", " número 42" — not a distance, floor or size. */
const HOUSE_NUMBER = /^\s*,?\s*(?:(?:n|num|numero)\s*[.ºo°]{0,2}\s*)?(\d{1,4})(?![\d.,]?\d)(?!\s*(?:m\b|m2|m²|metros|metres|min|km|º|ª|°))/;

/**
 * Is one of these addresses' streets written in the listing text as the flat's address? "number" when the house number written
 * after it is that address's own. Pure.
 */
export function namesStreet(description: string | undefined, addresses: (string | undefined)[]): "street" | "number" | undefined {
  if (!description) return undefined;
  const text = clean(description);
  let found: "street" | undefined;
  for (const a of addresses) {
    const re = a ? pattern(a) : undefined;
    if (!re) continue;
    const own = a!.match(/(\d+)\s*[A-Za-z]?\s*$/)?.[1];
    for (const m of text.matchAll(re)) {
      if (NOT_THE_ADDRESS.test(text.slice(Math.max(0, m.index! - 45), m.index!))) continue;
      const written = text.slice(m.index! + m[0].length).match(HOUSE_NUMBER)?.[1];
      if (own && written && Number(written) === Number(own)) return "number";
      found = "street";
    }
  }
  return found;
}
