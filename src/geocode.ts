// Address -> coordinates via the ICGC geocoder (Pelias-based, free, Catalonia only).
// Docs: https://openicgc.github.io/geocodificador-doc_en
import { getJson } from "./http.js";

export interface GeoResult {
  label: string;
  lat: number;
  lon: number;
  municipality?: string;
  postalCode?: string;
}

interface PeliasFeature {
  geometry: { coordinates: [number, number] };
  properties: Record<string, unknown>;
}

export function parseGeocoder(json: { features?: PeliasFeature[] }): GeoResult | null {
  const f = json.features?.[0];
  if (!f) return null;
  const p = f.properties ?? {};
  const [lon, lat] = f.geometry.coordinates;
  const str = (k: string) => (typeof p[k] === "string" ? (p[k] as string) : undefined);
  return {
    label: str("etiqueta") ?? str("label") ?? str("nom") ?? "",
    lat,
    lon,
    municipality: str("municipi") ?? str("locality"),
    postalCode: str("codi_postal") ?? str("postalcode"),
  };
}

// ICGC only knows Catalan street types: "Calle del Rec, 22" resolves to "Carrer del Call 22".
// A full word must be followed by a space; an abbreviation with a dot, slash or ordinal may be glued to the name.
const STREET_PREFIXES: [string, RegExp][] = (
  [
    ["Carrer", String.raw`calle(?!\S)|c/\.?|c\.`],
    ["Avinguda", String.raw`avenida(?!\S)|avda(?!\p{L})\.?|av\.`],
    ["Plaça", String.raw`plaza(?!\S)|pza(?!\p{L})\.?|pl\.`],
    ["Passeig", String.raw`paseo(?!\S)|p\.?º|pso\.`],
    ["Passatge", String.raw`pasaje(?!\S)|pje(?!\p{L})\.?`],
    ["Travessera", String.raw`traves[ií]a(?!\S)|trav\.`],
    ["Camí", String.raw`camino(?!\S)|cno\.`],
    ["Carretera", String.raw`carretera(?!\S)|ctra\.`],
    ["Ronda", String.raw`ronda(?!\S)|rda\.`],
    ["Rambla", String.raw`rambla(?!\S)|rbla\.`],
  ] as const
).map(([catalan, forms]) => [catalan, new RegExp(String.raw`^\s*(?:${forms})\s*`, "iu")]);

/** Rewrites a leading Spanish or abbreviated street type in Catalan; any other address is returned unchanged. */
export function normaliseCatalanAddress(address: string): string {
  for (const [catalan, prefix] of STREET_PREFIXES) {
    const m = prefix.exec(address);
    if (!m) continue;
    const rest = address.slice(m[0].length);
    return rest ? `${catalan} ${rest}` : catalan;
  }
  return address;
}

export async function geocode(address: string): Promise<GeoResult | null> {
  const url =
    "https://eines.icgc.cat/geocodificador/cerca?" +
    new URLSearchParams({ text: normaliseCatalanAddress(address), layers: "address", size: "1" });
  return parseGeocoder(await getJson(url));
}
