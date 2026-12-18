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

export async function geocode(address: string): Promise<GeoResult | null> {
  const url =
    "https://eines.icgc.cat/geocodificador/cerca?" +
    new URLSearchParams({ text: address, layers: "address", size: "1" });
  return parseGeocoder(await getJson(url));
}
