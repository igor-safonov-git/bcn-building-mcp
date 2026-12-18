// A unit-list index that fills itself (Node only): the on-demand form of `npm run index:units`, for the benchmark. A parcel the
// shards lack is asked from the Cadastre once, at the crawler's pace, and written to <dir>/units/<block>.json.gz, so it then
// behaves exactly like an indexed one: no subrequest charged, no network on later runs.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { fetchUnitList, type CadastreUnit } from "./cadastre.js";
import { slimUnit, unitShardKey, type PreIndex } from "./preindex.js";

export const FILL_GAP_MS = 400;
type Shard = Record<string, CadastreUnit[]>;
const read = (file: string): Shard => (existsSync(file) ? (JSON.parse(gunzipSync(readFileSync(file)).toString("utf8")) as Shard) : {});

export function fillingUnitList(dir: string, opts: { gapMs?: number; fetch?: typeof fetchUnitList } = {}): NonNullable<PreIndex["unitList"]> {
  const { gapMs = FILL_GAP_MS, fetch = fetchUnitList } = opts;
  let next = 0; // when the next request may start
  return async (parcelRef) => {
    const ref = parcelRef.toUpperCase().slice(0, 14);
    const file = join(dir, unitShardKey(ref));
    const have = read(file)[ref];
    if (have) return { units: have, list: [], errors: [] };
    const slot = Math.max(Date.now(), next);
    next = slot + gapMs;
    if (slot > Date.now()) await new Promise((r) => setTimeout(r, slot - Date.now()));
    const live = await fetch(ref);
    const units = (live.units.length ? live.units : live.list).map(slimUnit);
    if (!units.length) return undefined;
    // read again and replace in one step: other lookups may have written this block meanwhile
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, gzipSync(Buffer.from(JSON.stringify({ ...read(file), [ref]: units }))));
    renameSync(`${file}.tmp`, file);
    return { units, list: [], errors: [] };
  };
}
