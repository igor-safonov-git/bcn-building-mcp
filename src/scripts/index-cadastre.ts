// Export Cadastre INSPIRE ATOM "BU" (buildings) for ONE municipality into the pre-indexed form the Worker reads:
//   <out>/bu/<latIdx>_<lonIdx>.json.gz   ParcelFeature[] per 0.01° tile (latIdx = floor(lat*100))    -> R2 key bu/<tile>.json.gz
//   <out>/bu/_manifest.json              covered area + non-empty tiles (a tile absent from the manifest inside the area = empty)
//   <out>/bu-NNNN.sql                    D1 INSERTs into bu_parcels (schema: see index-icaen's schema.sql)
// Source: https://www.catastro.hacienda.gob.es/INSPIRE/Buildings/08/ES.SDGC.bu.atom_08.xml (one zip per municipality; CC BY 4.0).
// The ATOM GML is the same bu-ext2d:Building schema as the live WFS but in EPSG:25831 (UTM 31N): coordinates are converted to WGS84 here.
// (The ATOM "CP" cadastral-parcel layer is not exported: the finders only need building year / dwellings / use / envelope.)
//
//   npm run build && node dist/scripts/index-cadastre.js [--out index-out] [--ine 08900]      (08900 = Barcelona in Cadastre numbering)
import { mkdirSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { parseArgs } from "node:util";
import AdmZip from "adm-zip";
import { parseBuildingsGml, parseParcelsGml, ParcelFeature, VacantPlot } from "../cadastre.js";
import { fromUtm } from "../geo.js";
import { tileKeyFor, plotTileKey, BU_MANIFEST, CP_MANIFEST, BuManifest } from "../preindex.js";

const FEED = "https://www.catastro.hacienda.gob.es/INSPIRE/Buildings/08/ES.SDGC.bu.atom_08.xml";
const CP_FEED = "https://www.catastro.hacienda.gob.es/INSPIRE/CadastralParcels/08/ES.SDGC.CP.atom_08.xml";

/**
 * Highest numberOfFloorsAboveGround per parcel from an ATOM buildingpart.gml buffer (parts are "ES.SDGC.BU.<ref>_part<n>").
 * The live WFS leaves this out of bu:Building, so the index is the only place the finders get real floor counts from. Pure.
 */
export function parseAtomFloors(buf: Buffer): Map<string, number> {
  const floors = new Map<string, number>();
  for (const chunk of gmlChunks(buf))
    for (const block of chunk.split(/<bu-ext2d:BuildingPart[\s>]/).slice(1)) {
      const ref = /ES\.SDGC\.BU\.([0-9A-Z]{14})_part/.exec(block)?.[1];
      const n = Number(/<bu-ext2d:numberOfFloorsAboveGround[^>]*>\s*(\d+)\s*</.exec(block)?.[1]);
      if (ref && Number.isFinite(n) && n > 0) floors.set(ref, Math.max(floors.get(ref) ?? 0, n));
    }
  return floors;
}

/** Parcels of an ATOM cadastralparcel.gml buffer that carry no building (`built` = refs of the buildings layer), in WGS84. Pure. */
export function parseAtomVacantPlots(buf: Buffer, built: Set<string>, minM2 = 40): VacantPlot[] {
  const out: VacantPlot[] = [];
  for (const chunk of gmlChunks(buf))
    for (const p of parseParcelsGml(chunk)) {
      if (built.has(p.parcelRef) || p.x === undefined || p.y === undefined || (p.areaM2 !== undefined && p.areaM2 < minM2)) continue;
      const utm = Math.abs(p.x) > 1000;
      const [lat, lon] = utm ? fromUtm(p.x, p.y) : [p.x, p.y];
      out.push({ parcelRef: p.parcelRef, areaM2: p.areaM2, lat: +lat.toFixed(6), lon: +lon.toFixed(6) });
    }
  return out.sort((a, b) => a.parcelRef.localeCompare(b.parcelRef));
}

/** Empty plots grouped by 0.01° tile, plus the coverage manifest (bounds = the buildings' bounds: the same municipality). Pure. */
export function plotTiles(plots: VacantPlot[], bounds: BuManifest["bounds"]): { tiles: Map<string, VacantPlot[]>; manifest: BuManifest } {
  const tiles = new Map<string, VacantPlot[]>();
  for (const p of plots) {
    const k = plotTileKey(p.lat, p.lon);
    tiles.set(k, [...(tiles.get(k) ?? []), p]);
  }
  return { tiles, manifest: { v: 1, bounds, tiles: [...tiles.keys()].sort() } };
}

/** Convert an ATOM-GML ParcelFeature (UTM metres) to WGS84 in place-free fashion. Pure. WFS-style features (already degrees) pass through. */
export function toWgs84(p: ParcelFeature): ParcelFeature {
  const e = p.envelope;
  if (!e || Math.abs(e.south) < 1000) return p;
  // parseBuildingsGml reads corners as "lat lon"; in UTM files they are "easting northing", i.e. south = easting, west = northing
  const [s, w] = fromUtm(e.south, e.west);
  const [n, ea] = fromUtm(e.north, e.east);
  const r = (x: number) => +x.toFixed(6);
  const envelope = { south: r(Math.min(s, n)), north: r(Math.max(s, n)), west: r(Math.min(w, ea)), east: r(Math.max(w, ea)) };
  return { ...p, envelope, lat: r((envelope.south + envelope.north) / 2), lon: r((envelope.west + envelope.east) / 2) };
}

/** Split a big GML buffer into parseable chunks at feature boundaries (a 150 MB file must not become one JS string). Pure. */
export function* gmlChunks(buf: Buffer, size = 16 * 1024 * 1024): Generator<string> {
  const END = Buffer.from("</gml:featureMember>");
  let start = 0;
  while (start < buf.length) {
    let end = Math.min(buf.length, start + size);
    if (end < buf.length) {
      const at = buf.indexOf(END, end);
      end = at < 0 ? buf.length : at + END.length;
    }
    yield buf.subarray(start, end).toString("latin1");
    start = end;
  }
}

/** Buildings from an ATOM building.gml buffer, merged by parcel (a parcel with several buildings keeps the earliest year, summed dwellings). Pure. */
export function parseAtomBuildings(buf: Buffer): ParcelFeature[] {
  const byRef = new Map<string, ParcelFeature>();
  for (const chunk of gmlChunks(buf))
    for (const raw of parseBuildingsGml(chunk)) {
      const p = toWgs84(raw);
      const have = byRef.get(p.parcelRef);
      if (!have) { byRef.set(p.parcelRef, p); continue; }
      have.year = have.year && p.year ? Math.min(have.year, p.year) : have.year ?? p.year;
      have.dwellings = (have.dwellings ?? 0) + (p.dwellings ?? 0) || undefined;
      have.buildingUnits = (have.buildingUnits ?? 0) + (p.buildingUnits ?? 0) || undefined;
      have.grossAreaM2 = (have.grossAreaM2 ?? 0) + (p.grossAreaM2 ?? 0) || undefined;
      if (have.envelope && p.envelope)
        have.envelope = { south: Math.min(have.envelope.south, p.envelope.south), north: Math.max(have.envelope.north, p.envelope.north), west: Math.min(have.envelope.west, p.envelope.west), east: Math.max(have.envelope.east, p.envelope.east) };
    }
  return [...byRef.values()].sort((a, b) => a.parcelRef.localeCompare(b.parcelRef));
}

/** Group by 0.01° tile of the envelope centre. Pure. */
export function tilesOf(features: ParcelFeature[]): Map<string, ParcelFeature[]> {
  const m = new Map<string, ParcelFeature[]>();
  for (const p of features) {
    if (p.lat === undefined || p.lon === undefined) continue;
    const k = tileKeyFor(p.lat, p.lon);
    m.set(k, [...(m.get(k) ?? []), p]);
  }
  return m;
}

/** Coverage manifest: the indexed bounding box (tile-aligned) and which tiles are non-empty. Pure. */
export function manifestOf(features: ParcelFeature[], tiles: Map<string, ParcelFeature[]>): BuManifest {
  const lats = features.map((p) => p.lat).filter((x): x is number => x !== undefined), lons = features.map((p) => p.lon).filter((x): x is number => x !== undefined);
  const pad = 0.004; // parcels near the edge extend past their centre
  return {
    v: 1,
    bounds: { south: Math.min(...lats) - pad, north: Math.max(...lats) + pad, west: Math.min(...lons) - pad, east: Math.max(...lons) + pad },
    tiles: [...tiles.keys()].sort(),
  };
}

const q = (v: unknown) => (v === undefined || v === null ? "NULL" : typeof v === "number" ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
export function buInsertSql(features: ParcelFeature[], batch = 200): string {
  const out: string[] = [];
  for (let i = 0; i < features.length; i += batch) {
    const vals = features.slice(i, i + batch).map((p) => `(${[p.parcelRef, p.year, p.dwellings, p.buildingUnits, p.grossAreaM2, p.use, p.envelope?.south, p.envelope?.west, p.envelope?.north, p.envelope?.east, p.lat, p.lon, p.floorsAboveGround].map(q).join(",")})`);
    out.push(`INSERT OR REPLACE INTO bu_parcels (parcel_ref,year,dwellings,building_units,gross_area_m2,use,south,west,north,east,lat,lon,floors_above_ground) VALUES\n${vals.join(",\n")};`);
  }
  return out.join("\n");
}

async function zipOf(feedUrl: string, layer: string, ine: string): Promise<AdmZip> {
  const feed = await (await fetch(feedUrl)).text();
  const href = new RegExp(`href="([^"]*A\\.ES\\.SDGC\\.${layer}\\.${ine}\\.zip)"`).exec(feed)?.[1];
  if (!href) throw new Error(`municipality ${ine} not found in the Cadastre ATOM feed ${feedUrl}`);
  console.log(`downloading ${href}`);
  return new AdmZip(Buffer.from(await (await fetch(encodeURI(decodeURI(href)))).arrayBuffer()));
}

async function main() {
  const { values: v } = parseArgs({ options: { out: { type: "string", default: "index-out" }, ine: { type: "string", default: "08900" }, "no-plots": { type: "boolean", default: false } } });
  const zip = await zipOf(FEED, "BU", v.ine!);
  const entry = zip.getEntries().find((e) => /\.building\.gml$/.test(e.entryName));
  if (!entry) throw new Error("building.gml not found in the zip");
  const features = parseAtomBuildings(entry.getData());
  // Floor counts live on the building parts (a separate, heavier file): fold the highest one into each parcel.
  const parts = zip.getEntries().find((e) => /\.buildingpart\.gml$/.test(e.entryName));
  if (parts) {
    const floors = parseAtomFloors(parts.getData());
    for (const p of features) { const n = floors.get(p.parcelRef); if (n) p.floorsAboveGround = n; }
    console.log(`floors above ground known for ${features.filter((p) => p.floorsAboveGround).length} of ${features.length} parcels`);
  } else console.warn("buildingpart.gml not found in the zip: floorsAboveGround left out");
  mkdirSync(`${v.out}/bu`, { recursive: true });
  const tiles = tilesOf(features);
  for (const [key, list] of tiles) writeFileSync(`${v.out}/${key}`, gzipSync(Buffer.from(JSON.stringify(list)), { level: 9 }));
  const manifest = manifestOf(features, tiles);
  writeFileSync(`${v.out}/${BU_MANIFEST}`, JSON.stringify(manifest));
  for (let i = 0, n = 1; i < features.length; i += 20000, n++) writeFileSync(`${v.out}/bu-${String(n).padStart(4, "0")}.sql`, buInsertSql(features.slice(i, i + 20000)));
  console.log(`done: ${features.length} buildings in ${tiles.size} tiles under ${v.out}/bu (+ bu-NNNN.sql for D1)`);
  if (v["no-plots"]) return;
  // Empty plots (new-build sites): cadastral parcels that carry no building.
  const cp = (await zipOf(CP_FEED, "CP", v.ine!)).getEntries().find((e) => /\.cadastralparcel\.gml$/.test(e.entryName));
  if (!cp) throw new Error("cadastralparcel.gml not found in the CP zip");
  const plots = parseAtomVacantPlots(cp.getData(), new Set(features.map((p) => p.parcelRef)));
  const pt = plotTiles(plots, manifest.bounds);
  mkdirSync(`${v.out}/cp`, { recursive: true });
  for (const [key, list] of pt.tiles) writeFileSync(`${v.out}/${key}`, gzipSync(Buffer.from(JSON.stringify(list)), { level: 9 }));
  writeFileSync(`${v.out}/${CP_MANIFEST}`, JSON.stringify(pt.manifest));
  console.log(`done: ${plots.length} empty plots in ${pt.tiles.size} tiles under ${v.out}/cp`);
}

if (process.argv[1]?.endsWith("index-cadastre.js")) main().catch((e) => { console.error(e); process.exit(1); });
