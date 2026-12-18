// Builds public-data/transit.json.gz: metro / rail / tram / FGC stations and street exits of Barcelona (≈ 20 KB gzipped, far below
// Cloudflare's per-file asset limit), used to turn "2 min from Verdaguer" into coordinates.
// Source: Open Data BCN dataset "transports" (Equipament de transports i serveis relacionats), CKAN datastore, CC BY 4.0.
//
//   npm run build && node dist/scripts/build-transit.js [outFile]       (default public-data/transit.json.gz)
import { writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";

const RESOURCE = "e07dec0d-4aeb-40f3-b987-e1f35e088ce2";
const SQL_API = "https://opendata-ajuntament.barcelona.cat/data/api/action/datastore_search_sql";
const LAYERS: Record<string, string> = {
  "Metro i línies urbanes FGC": "metro",
  "Ferrocarrils Generalitat (FGC)": "fgc",
  RENFE: "rail",
  Tramvia: "tram",
  "Tren a l'aeroport": "rail",
  Funicular: "funicular",
};

export type TransitRow = [name: string, type: string, lat: number, lon: number, exit?: string];

/** "METRO (L4) - Verdaguer-" -> Verdaguer; "Verdaguer (Bailèn)-" -> Verdaguer + exit Bailèn; "RENFE - Sants-" -> Sants. Pure. */
export function parseEquipament(raw: string): { name: string; exit?: string; line?: string } | undefined {
  const s = raw.replace(/-+\s*$/, "").trim();
  if (!s) return undefined;
  const lined = /^(?:METRO|FGC|TRAM|RENFE|TRAMVIA|FUNICULAR|Tren AEROPORT|Rodalies)\s*(?:\(([^)]+)\))?\s*-\s*(.+)$/i.exec(s);
  if (lined) return { name: lined[2].trim(), line: lined[1] };
  const exit = /^(.+?)\s*\(([^)]+)\)$/.exec(s);
  if (exit) return { name: exit[1].trim(), exit: exit[2].trim() };
  return { name: s };
}

// A few landmarks that listings name but that are not transit stops (approximate centre, WGS84).
const LANDMARKS: TransitRow[] = [
  ["Basílica de la Sagrada Família", "landmark", 41.4036, 2.1744],
  ["Park Güell", "landmark", 41.4145, 2.1527],
  ["Camp Nou", "landmark", 41.3809, 2.1228],
  ["Hospital de Sant Pau", "landmark", 41.4125, 2.1744],
  ["Arc de Triomf", "landmark", 41.391, 2.1806],
  ["Plaça de Catalunya", "landmark", 41.387, 2.17],
  ["Parc de la Ciutadella", "landmark", 41.3881, 2.1869],
];

async function main() {
  const out = process.argv[2] ?? "public-data/transit.json.gz";
  const quoted = Object.keys(LAYERS).map((k) => `'${k.replace(/'/g, "''")}'`).join(",");
  const sql = `SELECT "EQUIPAMENT","NOM_CAPA","LATITUD","LONGITUD" FROM "${RESOURCE}" WHERE "NOM_CAPA" IN (${quoted}) ORDER BY "_id"`;
  const res = await fetch(`${SQL_API}?${new URLSearchParams({ sql })}`, { headers: { "User-Agent": "bcn-building-mcp build-transit" } });
  if (!res.ok) throw new Error(`Open Data BCN HTTP ${res.status}`);
  const body = (await res.json()) as { result: { records: Record<string, string>[] } };
  const rows: TransitRow[] = [];
  const seen = new Set<string>();
  for (const r of body.result.records) {
    const p = parseEquipament(r.EQUIPAMENT ?? "");
    const lat = Number(r.LATITUD), lon = Number(r.LONGITUD);
    if (!p || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const row: TransitRow = [p.name, LAYERS[r.NOM_CAPA] ?? "transit", +lat.toFixed(6), +lon.toFixed(6), ...(p.exit ? [p.exit] : [])] as TransitRow;
    const key = row.join("|");
    if (!seen.has(key)) { seen.add(key); rows.push(row); }
  }
  rows.push(...LANDMARKS);
  const json = JSON.stringify({ v: 1, source: "Open Data BCN: transports (CC BY 4.0) + approximate landmark centres", built: new Date().toISOString().slice(0, 10), p: rows });
  const gz = gzipSync(Buffer.from(json), { level: 9 });
  if (gz.length > 3_000_000) throw new Error("asset too large for Cloudflare (4 MB limit)");
  writeFileSync(out, gz);
  console.log(`wrote ${out}: ${rows.length} points, ${gz.length} bytes gzipped`);
}

if (process.argv[1]?.endsWith("build-transit.js")) main().catch((e) => { console.error(e); process.exit(1); });
