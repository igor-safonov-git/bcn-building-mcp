// Fill listing facts the caller left out from the free `description`: elevator / terrace / duplex / floor words
// (Spanish, Catalan, English). Explicit inputs always win; text only supplies what is missing — except that a floor in the text
// which contradicts the `floor` parameter is kept as `altFloor` (see floorClues).
import type { ListingFacts } from "./findListing.js";
import { floorCode, deaccent, ORDINALS } from "./findListing.js";

const flag = (text: string, yes: RegExp, no?: RegExp): boolean | undefined => (no?.test(text) ? false : yes.test(text) ? true : undefined);

// "farmacia en la planta baja", "bajos del edificio", "en los bajos hay..." describe the building, not the flat's floor.
const SHOP_BEFORE = /\b(farmacia|panaderia|forn|supermercado|supermercat|bar|cafeteria|restaurante?|local(es)?|comercio|tienda|botiga|parking|trastero)\b[^.,;]{0,25}$/;
const BUILDING_AFTER = /^\s+(del? (la )?(edificio|finca|bloque)|de l'edifici|hay\b|hi ha\b)/;
// "principal" alone is usually an adjective ("dormitorio principal", "calle principal"), so it needs a floor-like context.
const PRINCIPAL = /\b(piso|pis|en el|en un|es un) principal\b|(?<!\bla )\bplanta principal\b|(^|[.!?\n]\s*)principal\b|\bprincipal (?=[12][ªºa]\b|de (una )?finca)/;

// built on first use: findListing.ts imports this module, so its ORDINALS table is not ready while this one loads
let ordinalFloor: RegExp | undefined;
const ordinalRe = () =>
  (ordinalFloor ??= new RegExp(String.raw`\b(${[...new Set(Object.keys(ORDINALS).map(deaccent))].sort((a, b) => b.length - a.length).join("|")})(?:\s+(?:y|i)\s+ultim[ao])?\s+(?:piso|planta|pis)\b`));
const NUMBER_FLOOR = /\b(\d{1,2})\s*(?:º|ª|o|a|r|n|er|e)?\s*(?:piso|planta|pis)\b/;
const FLOOR_NUMBER = /\b(?:piso|planta|pis)\s*(?:n[º°]\s*)?(\d{1,2})\b(?!\s*(?:hab|dorm|bany|bano|m2|m²|metres|metros|anos|anys|[.,]\d))/;
// A bare "6ª" / "6º", unless it counts something else ("1ª línea de mar", "puerta 2ª", "de 1ª calidad", "1º de mayo").
const BARE_ORDINAL = /(?<![\d.,])(?<!\b(?:puerta|porta|escalera|escala|de)\s)(\d{1,2})\s*[ºª](?!\s*(?:linea|linia|calidad|qualitat|mano|ma\b|categoria|fase|generacion|generacio|hora|de (?:enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre|eso|primaria)\b))/;

/** Floor from phrases like "3º piso", "sexta planta", "setena planta", "planta 6", "6ª", "planta baja", "àtic". Undefined when not stated. */
export function floorFromText(text: string): string | undefined {
  const t = deaccent(text).toLowerCase();
  const word = /\b(sobreatico|sobreatic|atico|atic|entresuelo|entresol)\b/.exec(t)?.[1];
  if (word) return word;
  const n = NUMBER_FLOOR.exec(t)?.[1] ?? FLOOR_NUMBER.exec(t)?.[1];
  if (n) return n;
  const ord = ordinalRe().exec(t)?.[1];
  if (ord && floorCode(ord)) return ord;
  if (PRINCIPAL.test(t)) return "principal";
  for (const m of t.matchAll(/\b(planta baja|bajos|baixos|piso bajo)\b/g))
    if (!SHOP_BEFORE.test(t.slice(0, m.index)) && !BUILDING_AFTER.test(t.slice(m.index + m[0].length))) return m[1];
  return BARE_ORDINAL.exec(t)?.[1];
}

/** What the listing text says about the floor, compared with the explicit parameter. Pure. */
export function floorClues(parameter: string | undefined, description: string | undefined) {
  const text = description?.trim() ? floorFromText(description) : undefined;
  if (!text) return undefined;
  const conflict = !!parameter && floorCode(parameter) !== floorCode(text);
  return {
    ...(parameter ? { parameter } : {}),
    description: floorCode(text)!,
    conflict,
    ...(conflict
      ? { treatment: "Both floors are treated as possible: a certificate on the description's floor counts as a near (not exact) match, and the Cadastre check uses whichever floor the building supports better. Verify the floor with the seller." }
      : {}),
  };
}

/**
 * "Obra nueva", "nueva construcción", "promoción de obra nueva", "rehabilitación integral", "new development"… on de-accented
 * lower-case text. "A estrenar" alone is not enough: agencies also write it for a refurbished flat. Undefined when not stated.
 */
export function isNewBuildText(t: string): true | undefined {
  return /\b(obra nueva|obra nova|nueva construccion|nova construccio|nueva promocion|nova promocio|promocion de (viviendas|pisos)|promocio d['’]habitatges|sobre plano|sobre planol|new[- ]build|new development|newly built|rehabilitacion integral|rehabilitacio integral|edificio (totalmente|completamente|integramente) rehabilitado|finca (totalmente|completamente|integramente) rehabilitada|edifici totalment rehabilitat)\b/.test(t) ? true : undefined;
}

/** Refurbished-building wording, and "a estrenar", on de-accented lower-case text. Wider than isNewBuildText: retrieval only. */
export function isRehabText(t: string): boolean {
  return /\b(a estrenar|(edificio|finca) (recien |recientemente )?rehabilitad[oa]|(edifici|finca) (recentment )?rehabilitad?[ta])\b/.test(t);
}

/** Recent enough that the Cadastre may still describe the site as it was before the works. */
export const RECENT_YEAR = 2023;

/**
 * Should retrieval keep parcels it would normally leave out (other use, far year, few dwellings)? New-build, rehabilitated,
 * "a estrenar" or recent listings. An explicit newBuild wins. Scoring priors and the empty-plot lookup still need newBuild. Pure.
 */
export function newOrRehab(f: ListingFacts): boolean {
  if (f.newBuild !== undefined) return f.newBuild;
  const t = deaccent(f.description ?? "").toLowerCase();
  return (f.yearBuilt ?? 0) >= RECENT_YEAR || isNewBuildText(t) === true || isRehabText(t);
}

export function withTextClues(f: ListingFacts): ListingFacts {
  const d = f.description?.trim();
  if (!d) return f;
  const t = deaccent(d).toLowerCase();
  return {
    ...f,
    hasElevator: f.hasElevator ?? flag(t, /\b(con ascensor|amb ascensor|ascensor|elevator|lift)\b/, /\b(sin ascensor|sense ascensor|ni ascensor|no (tiene|hay|dispone de|cuenta con|te|hi ha) ascensor|no disposa d['’]ascensor|no elevator|no lift|without (an )?(elevator|lift))\b/),
    hasTerrace: f.hasTerrace ?? flag(t, /\b(terraza|terrassa|terrace|balcon grande|azotea)\b/),
    isDuplex: f.isDuplex ?? flag(t, /\b(duplex|duplex)\b/),
    newBuild: f.newBuild ?? isNewBuildText(t),
    floor: f.floor ?? floorFromText(d),
    ...(floorClues(f.floor, d)?.conflict ? { altFloor: floorClues(f.floor, d)!.description } : {}),
  };
}
