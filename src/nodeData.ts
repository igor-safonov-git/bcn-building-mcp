// Node-only data initialisation (Express server + CLI). NOT imported by the Worker, which loads the same data from its bindings.
//  - transit.json[.gz] (metro/rail exits for walking-time clues) from DATA_DIR or ./public-data
//  - barris.json[.gz] and parcels-summary.json[.gz] (static Barcelona building index) from the same places
//  - PREINDEX_DIR: a directory holding the same shard layout as the R2 bucket (icaen/<postcode>.json.gz, bu/<tile>.json.gz)
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { setTransitData, transitLoaded } from "./poi.js";
import { setBarriData, barrisLoaded } from "./barris.js";
import { setParcelsSummaryData, parcelsSummaryLoaded } from "./parcelsSummary.js";
import { setPreIndex, shardIndex, ShardReader } from "./preindex.js";
import { applyLrOverrides } from "./bayes.js";
import { initReplayCache } from "./replayCache.js";
import { fillingUnitList } from "./unitFill.js";

function readJson(path: string): unknown | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const raw = readFileSync(path);
    return JSON.parse((path.endsWith(".gz") ? gunzipSync(raw) : raw).toString("utf8"));
  } catch {
    return undefined;
  }
}

export const dirReader = (dir: string): ShardReader => async (key) => readJson(join(dir, key)) ?? readJson(join(dir, key.replace(/\.gz$/, "")));

let done = false;
export function initNodeData(env: Record<string, string | undefined> = process.env) {
  if (done) return;
  done = true;
  for (const dir of [env.DATA_DIR ?? join(process.cwd(), "data"), join(process.cwd(), "public-data")])
    if (!barrisLoaded()) setBarriData(readJson(join(dir, "barris.json")) ?? readJson(join(dir, "barris.json.gz")));
  for (const dir of [env.DATA_DIR ?? join(process.cwd(), "data"), join(process.cwd(), "public-data")])
    if (!parcelsSummaryLoaded()) setParcelsSummaryData(readJson(join(dir, "parcels-summary.json")) ?? readJson(join(dir, "parcels-summary.json.gz")));
  if (!transitLoaded()) {
    for (const dir of [env.DATA_DIR ?? join(process.cwd(), "data"), join(process.cwd(), "public-data")])
      for (const name of ["transit.json", "transit.json.gz"]) {
        const d = readJson(join(dir, name));
        if (d) { setTransitData(d); return afterTransit(env); }
      }
  }
  afterTransit(env);
}

function afterTransit(env: Record<string, string | undefined>) {
  // HTTP_CACHE_DIR: record outbound responses there and replay them next time (HTTP_CACHE_OFFLINE=1: never go live;
  // HTTP_CACHE_MODE=mixed: go live for the Cadastre only). See replayCache.ts.
  initReplayCache(env);
  // Fitted likelihood ratios (`npm run fit:lr` writes the file): replace the expert defaults.
  if (env.LR_TABLE_FILE) {
    const fitted = readJson(env.LR_TABLE_FILE) as { lr?: Record<string, number> } | Record<string, number> | undefined;
    if (fitted) applyLrOverrides(((fitted as { lr?: Record<string, number> }).lr ?? fitted) as Record<string, number>);
  }
  if (env.PREINDEX_DIR) {
    const index = shardIndex(dirReader(env.PREINDEX_DIR), { municipality: env.PREINDEX_MUNICIPALITY, bu: true });
    // PREINDEX_FILL_UNITS=1: a unit list the index lacks is crawled on demand, written into it and served from it
    setPreIndex(/^(1|true|yes)$/i.test(env.PREINDEX_FILL_UNITS ?? "") ? { ...index, unitList: fillingUnitList(env.PREINDEX_DIR) } : index);
  }
}
