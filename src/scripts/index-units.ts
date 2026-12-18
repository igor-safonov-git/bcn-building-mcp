// Crawl the Cadastre unit lists (Consulta_DNPRC: every unit of a parcel with floor, use, m², year) into the pre-indexed form
// the Worker reads, so a radius search needs no live per-parcel request:
//   <index>/units/<block>.json.gz   { [parcelRef]: CadastreUnit[] }   one shard per city block (first 5 chars of the reference)
//
// Input: the buildings index written by `npm run index:cadastre` (<index>/bu/*.json.gz). Residential parcels only.
// The crawl is polite (one request at a time, --gap ms apart) and resumable: parcels already in a shard are skipped, shards are
// written as it goes. Barcelona has ≈ 70 000 residential parcels: at 400 ms that is ≈ 8 hours, so run it in pieces
// (--limit, --bbox) or leave it overnight. Re-run every few months (the INSPIRE files are refreshed about twice a year).
//
//   npm run build && node dist/scripts/index-units.js --index index-out [--limit 2000] [--gap 400] [--bbox 41.40,2.17,41.42,2.20]
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { queryRef, CadastreUnit, ParcelFeature } from "../cadastre.js";
import { unitShardKey } from "../preindex.js";

export type UnitShard = Record<string, CadastreUnit[]>;

/** Residential (or use-less) parcels inside the optional bbox, sorted by reference so one block is crawled in one go. Pure. */
export function parcelsToCrawl(features: ParcelFeature[], bbox?: { south: number; west: number; north: number; east: number }): string[] {
  return [...new Set(features
    .filter((p) => !p.use || p.use.startsWith("1_"))
    .filter((p) => !bbox || (p.lat !== undefined && p.lon !== undefined && p.lat >= bbox.south && p.lat <= bbox.north && p.lon >= bbox.west && p.lon <= bbox.east))
    .map((p) => p.parcelRef.toUpperCase().slice(0, 14)))].sort();
}

/** Keep only what the finders read, so shards stay small. Pure. */
export const slimUnit = (u: CadastreUnit): CadastreUnit =>
  Object.fromEntries(Object.entries({ ref: u.ref, stair: u.stair, floor: u.floor, door: u.door, street: u.street, portal: u.portal, use: u.use, areaM2: u.areaM2, yearBuilt: u.yearBuilt }).filter(([, v]) => v !== undefined)) as unknown as CadastreUnit;

const readShard = (file: string): UnitShard => (existsSync(file) ? (JSON.parse(gunzipSync(readFileSync(file)).toString("utf8")) as UnitShard) : {});
const writeShard = (file: string, shard: UnitShard) => writeFileSync(file, gzipSync(Buffer.from(JSON.stringify(shard)), { level: 9 }));

async function main() {
  const { values: v } = parseArgs({ options: { index: { type: "string", default: "index-out" }, limit: { type: "string" }, gap: { type: "string", default: "400" }, bbox: { type: "string" } } });
  const dir = v.index!;
  const buDir = join(dir, "bu");
  if (!existsSync(buDir)) throw new Error(`${buDir} not found: run \`npm run index:cadastre -- --out ${dir}\` first`);
  const features: ParcelFeature[] = readdirSync(buDir).filter((f) => f.endsWith(".json.gz")).flatMap((f) => JSON.parse(gunzipSync(readFileSync(join(buDir, f))).toString("utf8")) as ParcelFeature[]);
  const b = v.bbox?.split(",").map(Number);
  const refs = parcelsToCrawl(features, b?.length === 4 && b.every(Number.isFinite) ? { south: b[0], west: b[1], north: b[2], east: b[3] } : undefined);
  mkdirSync(join(dir, "units"), { recursive: true });
  const limit = v.limit ? Number(v.limit) : Infinity;
  const gap = Math.max(150, Number(v.gap));
  let fetched = 0, skipped = 0, failed = 0, open: { key: string; shard: UnitShard; dirty: boolean } | undefined;
  const flush = () => { if (open?.dirty) writeShard(join(dir, open.key), open.shard); };
  for (const ref of refs) {
    if (fetched >= limit) break;
    const key = unitShardKey(ref);
    if (open?.key !== key) { flush(); open = { key, shard: readShard(join(dir, key)), dirty: false }; }
    if (open.shard[ref]) { skipped++; continue; }
    try {
      const r = await queryRef(ref);
      const units = (r.units.length ? r.units : r.list).map(slimUnit);
      if (units.length) { open.shard[ref] = units; open.dirty = true; fetched++; } else failed++;
    } catch (e) {
      failed++;
      console.warn(`${ref}: ${(e as Error).message}`);
    }
    if ((fetched + failed) % 100 === 0) { flush(); if (open) open.dirty = false; console.log(`${fetched} fetched, ${skipped} already indexed, ${failed} failed of ${refs.length}`); }
    await new Promise((r) => setTimeout(r, gap));
  }
  flush();
  console.log(`done: ${fetched} unit lists fetched, ${skipped} already indexed, ${failed} failed; ${refs.length - fetched - skipped - failed} parcels left (re-run to continue)`);
}

if (process.argv[1]?.endsWith("index-units.js")) main().catch((e) => { console.error(e); process.exit(1); });
