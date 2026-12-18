// Optional pre-indexed data (built by `npm run index:icaen` / `index:cadastre`, see docs in README "Pre-indexing").
// When configured the finders read ICAEN certificates and Cadastre buildings from D1 / R2 / static-asset shards instead of
// the live Socrata / WFS services; when nothing is bound, or a lookup misses, they fall back to the live services unchanged.
//
// Layout (same files for R2, Workers Static Assets and a local directory):
//   icaen/<postcode>.json.gz   rows (Socrata column names) of residential certificates in that postcode
//   bu/<latIdx>_<lonIdx>.json.gz   ParcelFeature[] whose envelope centre lies in the 0.01° tile (latIdx = floor(lat*100))
// D1 (schema in src/scripts/index-schema.sql): table `icaen_certs` (Socrata column names + `poblacio_norm`) and `bu_parcels`.
//
// This module is runtime-agnostic: no Node-only globals, so it can ship in the Worker bundle.
import type { Budget } from "./http.js";
import type { BBox } from "./geo.js";
import type { ParcelFeature, VacantPlot, CadastreUnit } from "./cadastre.js";
import { requestContext } from "./context.js";

export type CertRow = Record<string, unknown>;
export interface ValueRanges {
  kwh?: [number, number];
  co2?: [number, number];
  municipality: string;
  postcodes: string[];
}

export interface PreIndex {
  /** Rows for one exact `num_cas`; undefined = not available here (fall back to live). */
  certRowsByNumber?(numCas: string, budget?: Budget): Promise<CertRow[] | undefined>;
  /** Rows within the kWh/CO₂ ranges; undefined = cannot answer (fall back to live). */
  certRowsByValue?(q: ValueRanges, budget?: Budget): Promise<{ rows: CertRow[]; truncated: boolean } | undefined>;
  /** Cadastre buildings whose envelope intersects the bbox; undefined = tiles not indexed (fall back to the live WFS). */
  buildingsInBBox?(b: BBox, budget?: Budget): Promise<ParcelFeature[] | undefined>;
  /** Consulta_DNPRC answer (every unit with floor, use, m², year) of one 14-char parcel; undefined = not indexed (go live). */
  unitList?(parcelRef: string, budget?: Budget): Promise<UnitList | undefined>;
  /** Parcels with no building inside the bbox; undefined = not indexed here (fall back to the live WFS). */
  vacantPlotsInBBox?(b: BBox, budget?: Budget): Promise<VacantPlot[] | undefined>;
  /** Write-through: note a unit list that was just read from the live Cadastre (kept in memory until flushUnitLists). */
  rememberUnitList?(parcelRef: string, units: CadastreUnit[]): void;
  /** Store the remembered unit lists; stops while `keepFree` requests are still left in the budget. Returns blocks written. */
  flushUnitLists?(budget?: Budget, keepFree?: number): Promise<number>;
  /** Read the stored unit lists of many parcels at once (most important first); returns every list found in the blocks read. */
  prefetchUnitBlocks?(parcelRefs: string[], budget?: Budget, opts?: PrefetchOpts): Promise<Map<string, CadastreUnit[]>>;
}

export interface PrefetchOpts {
  /** Stop while this many requests are still left in the budget. */
  keepFree?: number;
  /** Most blocks to read from the store. */
  maxBlocks?: number;
  /** A store that has shown nothing after this many empty blocks in a row is taken to be cold for the area. */
  maxConsecutiveEmpty?: number;
}

/** Keep only what the finders read of a unit, so stored lists stay small. Pure. */
export const slimUnit = (u: CadastreUnit): CadastreUnit =>
  Object.fromEntries(Object.entries({ ref: u.ref, stair: u.stair, floor: u.floor, door: u.door, street: u.street, portal: u.portal, use: u.use, areaM2: u.areaM2, yearBuilt: u.yearBuilt }).filter(([, v]) => v !== undefined)) as unknown as CadastreUnit;

/** Same shape as cadastre.parseDnprc returns. */
export interface UnitList { units: CadastreUnit[]; list: CadastreUnit[]; errors: string[] }

/**
 * Unit lists are sharded by city block: the first 5 characters of a parcel reference are its block (manzana), so the ≈ 60 parcels
 * of a 180 m circle live in ≈ 10–20 shards instead of 60 live requests. `units/<block>.json.gz` = { [parcelRef]: CadastreUnit[] }.
 */
export const unitShardKey = (parcelRef: string) => `units/${parcelRef.slice(0, 5).toUpperCase()}.json.gz`;
/** `cp/<latIdx>_<lonIdx>.json.gz` = VacantPlot[] (plots with no building), same 0.01° tiles as the buildings. */
export const plotTileKey = (lat: number, lon: number) => `cp/${Math.floor(lat * 100)}_${Math.floor(lon * 100)}.json.gz`;
export const CP_MANIFEST = "cp/_manifest.json";

let current: PreIndex | undefined;
export const setPreIndex = (p: PreIndex | undefined) => { current = p; };
/** The pre-index of the current request (context.ts) when one is set, else the process-wide one. */
export const getPreIndex = (): PreIndex | undefined => {
  const ctx = requestContext();
  return ctx && ctx.preIndex !== undefined ? ctx.preIndex ?? undefined : current;
};

// ---------- sharded JSON (R2 / static assets / local directory) ----------
/** Reads one shard by key ("icaen/08018.json.gz"); undefined when it does not exist. */
export type ShardReader = (key: string) => Promise<unknown | undefined>;

/** `bu/_manifest.json`, written by index-cadastre: area covered by the index and the non-empty tiles. */
export const BU_MANIFEST = "bu/_manifest.json";
export interface BuManifest { v: 1; bounds: { south: number; west: number; north: number; east: number }; tiles: string[] }
const isManifest = (m: unknown): m is BuManifest => !!m && typeof m === "object" && Array.isArray((m as BuManifest).tiles) && !!(m as BuManifest).bounds;

export const MAX_INDEX_ROWS = 5000; // same cap as one live Socrata page

export const normMunicipality = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase().trim();

/** floor(lat*100), floor(lon*100) tile indexes covering a bbox. */
export function tileKeys(b: BBox): string[] {
  const out: string[] = [];
  for (let la = Math.floor(b.south * 100); la <= Math.floor(b.north * 100); la++)
    for (let lo = Math.floor(b.west * 100); lo <= Math.floor(b.east * 100); lo++) out.push(`bu/${la}_${lo}.json.gz`);
  return out;
}
export const tileKeyFor = (lat: number, lon: number) => `bu/${Math.floor(lat * 100)}_${Math.floor(lon * 100)}.json.gz`;

const inBox = (v: unknown, r?: [number, number]) => {
  if (!r) return true;
  const n = Number(v);
  return Number.isFinite(n) && n >= r[0] && n <= r[1];
};

const intersects = (e: BBox | undefined, b: BBox) => !!e && e.south <= b.north && e.north >= b.south && e.west <= b.east && e.east >= b.west;

/**
 * PreIndex over JSON shards. `municipality` is what the shards cover (certificates carry it, so a request for another town
 * returns undefined and goes live). Number lookups need D1 (a shard per postcode cannot be addressed by num_cas).
 */
export function shardIndex(read: ShardReader, opts: { municipality?: string; bu?: boolean; remote?: boolean } = {}): PreIndex {
  const covered = normMunicipality(opts.municipality ?? "Barcelona");
  let manifest: Promise<BuManifest | undefined> | undefined;
  let plotManifest: Promise<BuManifest | undefined> | undefined;
  // block shards already read by this isolate: the parcels of one block are asked for one after another
  const unitShards = new Map<string, Promise<Record<string, CadastreUnit[]> | undefined>>();
  // R2 / asset reads are subrequests too: charge them (a local directory is free)
  const get = (key: string, budget?: Budget) => {
    if (opts.remote) budget?.take();
    return read(key);
  };
  return {
    async certRowsByValue(q, budget) {
      if (normMunicipality(q.municipality) !== covered) return undefined;
      if (!q.postcodes.length) return undefined; // the whole city would be 42 shards: let the live API do it
      const rows: CertRow[] = [];
      for (const pc of q.postcodes.slice(0, 6)) {
        const shard = await get(`icaen/${pc}.json.gz`, budget);
        if (!Array.isArray(shard)) return undefined; // partial index = unsafe to trust
        for (const r of shard as CertRow[])
          if (inBox(r.energia_prim_ria_no_renovable, q.kwh) && inBox(r.emissions_de_co2, q.co2)) rows.push(r);
      }
      rows.sort((a, b) => String(a.num_cas).localeCompare(String(b.num_cas)));
      return { rows: rows.slice(0, MAX_INDEX_ROWS), truncated: rows.length > MAX_INDEX_ROWS };
    },
    async buildingsInBBox(b, budget) {
      if (!opts.bu) return undefined;
      const out = new Map<string, ParcelFeature>();
      // tiles are keyed by the envelope CENTRE, a big parcel may lie in a neighbouring tile: pad by ~330 m
      const pad = 0.003;
      const keys = tileKeys({ south: b.south - pad, north: b.north + pad, west: b.west - pad, east: b.east + pad });
      // The exporter only writes non-empty tiles, so a missing tile is "empty" only when the manifest says the area is covered.
      manifest ??= get(BU_MANIFEST, budget).then((m) => (isManifest(m) ? m : undefined)).catch(() => undefined);
      const man = await manifest;
      if (man && !(b.south >= man.bounds.south && b.north <= man.bounds.north && b.west >= man.bounds.west && b.east <= man.bounds.east)) return undefined;
      const have = man ? new Set(man.tiles) : undefined;
      for (const key of keys) {
        if (have && !have.has(key)) continue; // covered but empty
        const shard = await get(key, budget);
        if (!Array.isArray(shard)) return undefined; // listed (or manifest-less) but unreadable: do not trust a partial answer
        for (const f of shard as ParcelFeature[]) if (intersects(f.envelope, b)) out.set(f.parcelRef, f);
      }
      return [...out.values()];
    },
    async unitList(parcelRef, budget) {
      const ref = parcelRef.toUpperCase().slice(0, 14);
      const key = unitShardKey(ref);
      if (!unitShards.has(key)) {
        unitShards.set(key, get(key, budget).then((s) => (s && typeof s === "object" && !Array.isArray(s) ? (s as Record<string, CadastreUnit[]>) : undefined)).catch(() => undefined));
        if (unitShards.size > 400) unitShards.delete(unitShards.keys().next().value as string);
      }
      const units = (await unitShards.get(key))?.[ref];
      return Array.isArray(units) && units.length ? { units, list: [], errors: [] } : undefined; // not indexed = ask the live Cadastre
    },
    async vacantPlotsInBBox(b, budget) {
      plotManifest ??= get(CP_MANIFEST, budget).then((m) => (isManifest(m) ? m : undefined)).catch(() => undefined);
      const man = await plotManifest;
      // Without a manifest there is no telling an empty tile from an unindexed one.
      if (!man || !(b.south >= man.bounds.south && b.north <= man.bounds.north && b.west >= man.bounds.west && b.east <= man.bounds.east)) return undefined;
      const have = new Set(man.tiles);
      const out: VacantPlot[] = [];
      for (let la = Math.floor(b.south * 100); la <= Math.floor(b.north * 100); la++)
        for (let lo = Math.floor(b.west * 100); lo <= Math.floor(b.east * 100); lo++) {
          const key = `cp/${la}_${lo}.json.gz`;
          if (!have.has(key)) continue;
          const shard = await get(key, budget);
          if (!Array.isArray(shard)) return undefined;
          for (const p of shard as VacantPlot[]) if (p.lat >= b.south && p.lat <= b.north && p.lon >= b.west && p.lon <= b.east) out.push(p);
        }
      return out;
    },
  };
}

// ---------- Cloudflare R2 / static assets as shard readers ----------
export interface R2Like { get(key: string): Promise<{ body: ReadableStream | null; json(): Promise<unknown> } | null> }

async function gunzipJson(body: ReadableStream): Promise<unknown> {
  return new Response(body.pipeThrough(new DecompressionStream("gzip"))).json();
}

export const r2Reader = (bucket: R2Like, prefix = ""): ShardReader => async (key) => {
  try {
    const obj = await bucket.get(prefix + key);
    if (!obj || !obj.body) return undefined;
    return key.endsWith(".gz") ? await gunzipJson(obj.body) : await obj.json();
  } catch {
    return undefined;
  }
};

export const assetReader = (assets: { fetch(req: Request): Promise<Response> }, origin: string, prefix = "index/"): ShardReader => async (key) => {
  try {
    const r = await assets.fetch(new Request(`${origin}/${prefix}${key}`));
    if (!r.ok || !r.body) { await r.body?.cancel(); return undefined; }
    return key.endsWith(".gz") ? await gunzipJson(r.body) : await r.json();
  } catch {
    return undefined;
  }
};

// ---------- Cloudflare KV: unit lists that fill themselves in ----------
export interface KvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
}
/** The Cadastre refreshes its data about twice a year: a stored unit list is trusted for this long. */
export const UNITS_TTL_S = 180 * 24 * 3600;
export const unitBlockKey = (parcelRef: string) => `units:${parcelRef.slice(0, 5).toUpperCase()}`;

/**
 * Write-through unit-list store on Workers KV, one value per city block (`units:<block>` = { [parcelRef]: CadastreUnit[] }).
 * Every unit list a search reads from the live Cadastre is remembered and written at the end of that search, so the parcels
 * of an area the digest keeps searching stop costing live requests after the first time — no crawl needed. One read per block
 * per request; every read and write is charged to the Budget. Two searches writing the same block at once can lose one
 * entry: it is simply fetched (and stored) again next time.
 */
export function kvUnitIndex(kv: KvLike, opts: { ttlS?: number } = {}): PreIndex {
  const blocks = new Map<string, Promise<Record<string, CadastreUnit[]>>>();
  const pending = new Map<string, CadastreUnit[]>();
  /** Set once the store turned out to hold nothing around here: unitList then spends no request on unread blocks. */
  let coldStopped = false;
  const load = (key: string, budget?: Budget) => {
    if (!blocks.has(key)) {
      budget?.take();
      blocks.set(key, kv.get(key).then((s) => (s ? (JSON.parse(s) as Record<string, CadastreUnit[]>) : {})).catch(() => ({})));
    }
    return blocks.get(key)!;
  };
  return {
    async unitList(parcelRef, budget) {
      const ref = parcelRef.toUpperCase().slice(0, 14);
      const key = unitBlockKey(ref);
      if (coldStopped && !blocks.has(key)) return undefined;
      const units = (await load(key, budget))[ref];
      return Array.isArray(units) && units.length ? { units, list: [], errors: [] } : undefined;
    },
    async prefetchUnitBlocks(parcelRefs, budget, { keepFree = 0, maxBlocks = Infinity, maxConsecutiveEmpty = 4 } = {}) {
      const found = new Map<string, CadastreUnit[]>();
      const wanted = new Set(parcelRefs.map((r) => r.toUpperCase().slice(0, 14)));
      let read = 0, empty = 0, hits = 0;
      for (const key of new Set([...wanted].map(unitBlockKey))) {
        if (!blocks.has(key)) {
          // a block this request already holds costs nothing; new ones stop at the limits
          if (coldStopped || read >= maxBlocks || (budget && budget.remaining <= keepFree)) continue;
          read++;
        }
        const entries = Object.entries(await load(key, budget));
        empty = entries.length ? 0 : empty + 1;
        for (const [ref, units] of entries) {
          if (!Array.isArray(units) || !units.length) continue;
          found.set(ref, units);
          if (wanted.has(ref)) hits++;
        }
        if (!hits && empty >= maxConsecutiveEmpty) coldStopped = true;
      }
      return found;
    },
    rememberUnitList(parcelRef, units) {
      if (units.length && units.every((u) => u.use !== undefined)) pending.set(parcelRef.toUpperCase().slice(0, 14), units.map(slimUnit));
    },
    async flushUnitLists(budget, keepFree = 0) {
      const byBlock = new Map<string, string[]>();
      for (const ref of pending.keys()) byBlock.set(unitBlockKey(ref), [...(byBlock.get(unitBlockKey(ref)) ?? []), ref]);
      let written = 0;
      for (const [key, refs] of byBlock) {
        // a block not read yet costs a read as well as the write
        if (budget && budget.remaining - (blocks.has(key) ? 1 : 2) < keepFree) continue; // a block already read may still fit
        const merged = { ...(await load(key, budget)) };
        for (const ref of refs) merged[ref] = pending.get(ref)!;
        try {
          budget?.take();
          await kv.put(key, JSON.stringify(merged), { expirationTtl: opts.ttlS ?? UNITS_TTL_S });
          blocks.set(key, Promise.resolve(merged));
          for (const ref of refs) pending.delete(ref);
          written++;
        } catch (e) {
          if ((e as Error).name === "BudgetExceededError") break;
          // a failed write only means the list is fetched again another day
        }
      }
      return written;
    },
  };
}

// ---------- Cloudflare D1 ----------
export interface D1Like {
  prepare(sql: string): { bind(...v: unknown[]): { all<T = Record<string, unknown>>(): Promise<{ results: T[] }> } };
}

/** D1 index. Each query is one subrequest and is charged to the Budget (a refusal propagates as BudgetExceededError). */
export function d1Index(db: D1Like, opts: { municipality?: string } = {}): PreIndex {
  const covered = normMunicipality(opts.municipality ?? "Barcelona");
  const all = async (sql: string, args: unknown[], budget?: Budget) => {
    budget?.take();
    return (await db.prepare(sql).bind(...args).all()).results as CertRow[];
  };
  return {
    certRowsByNumber: (numCas, budget) => all("SELECT * FROM icaen_certs WHERE num_cas = ? LIMIT 50", [numCas.toUpperCase()], budget),
    async certRowsByValue(q, budget) {
      if (normMunicipality(q.municipality) !== covered) return undefined;
      const where: string[] = ["poblacio_norm = ?"];
      const args: unknown[] = [covered];
      if (q.kwh) { where.push("energia_prim_ria_no_renovable BETWEEN ? AND ?"); args.push(...q.kwh); }
      if (q.co2) { where.push("emissions_de_co2 BETWEEN ? AND ?"); args.push(...q.co2); }
      if (q.postcodes.length) { where.push(`codi_postal IN (${q.postcodes.map(() => "?").join(",")})`); args.push(...q.postcodes); }
      const rows = await all(`SELECT * FROM icaen_certs WHERE ${where.join(" AND ")} ORDER BY num_cas LIMIT ${MAX_INDEX_ROWS + 1}`, args, budget);
      return { rows: rows.slice(0, MAX_INDEX_ROWS), truncated: rows.length > MAX_INDEX_ROWS };
    },
    async buildingsInBBox(b, budget) {
      const rows = await all(
        "SELECT * FROM bu_parcels WHERE lat BETWEEN ? AND ? AND lon BETWEEN ? AND ? AND south <= ? AND north >= ? AND west <= ? AND east >= ? LIMIT 5000",
        [b.south - 0.003, b.north + 0.003, b.west - 0.003, b.east + 0.003, b.north, b.south, b.east, b.west], budget,
      );
      if (!rows.length) return undefined; // empty = probably not indexed here
      return rows.map((r) => ({
        parcelRef: String(r.parcel_ref),
        year: r.year == null ? undefined : Number(r.year),
        dwellings: r.dwellings == null ? undefined : Number(r.dwellings),
        buildingUnits: r.building_units == null ? undefined : Number(r.building_units),
        grossAreaM2: r.gross_area_m2 == null ? undefined : Number(r.gross_area_m2),
        use: r.use == null ? undefined : String(r.use),
        envelope: { south: Number(r.south), west: Number(r.west), north: Number(r.north), east: Number(r.east) },
        lat: Number(r.lat),
        lon: Number(r.lon),
        ...(r.floors_above_ground == null ? {} : { floorsAboveGround: Number(r.floors_above_ground) }),
      }));
    },
  };
}

/** Combine several indexes: the first one that answers (non-undefined) wins, for each lookup. Errors count as "no answer". */
export function chainIndexes(...list: (PreIndex | undefined)[]): PreIndex | undefined {
  const xs = list.filter((x): x is PreIndex => !!x);
  if (!xs.length) return undefined;
  const first = async <A extends unknown[], R>(pick: (i: PreIndex) => ((...a: A) => Promise<R | undefined>) | undefined, ...args: A) => {
    for (const i of xs) {
      const fn = pick(i);
      if (!fn) continue;
      try {
        const r = await fn.apply(i, args);
        if (r !== undefined) return r;
      } catch (e) {
        if ((e as Error).name === "BudgetExceededError") throw e;
      }
    }
    return undefined;
  };
  return {
    certRowsByNumber: (n, b) => first((i) => i.certRowsByNumber, n, b),
    certRowsByValue: (q, b) => first((i) => i.certRowsByValue, q, b),
    buildingsInBBox: (bb, b) => first((i) => i.buildingsInBBox, bb, b),
    unitList: (ref, b) => first((i) => i.unitList, ref, b),
    vacantPlotsInBBox: (bb, b) => first((i) => i.vacantPlotsInBBox, bb, b),
    rememberUnitList: (ref, units) => { for (const i of xs) i.rememberUnitList?.(ref, units); },
    // Offered only when a member has them: callers set requests aside for the write-back.
    ...(xs.some((i) => i.flushUnitLists)
      ? {
          flushUnitLists: async (b?: Budget, keepFree?: number) => {
            let n = 0;
            for (const i of xs) n += (await i.flushUnitLists?.(b, keepFree)) ?? 0;
            return n;
          },
        }
      : {}),
    ...(xs.some((i) => i.prefetchUnitBlocks)
      ? {
          prefetchUnitBlocks: async (refs: string[], b?: Budget, o?: PrefetchOpts) => {
            const found = new Map<string, CadastreUnit[]>();
            for (const i of xs) for (const [ref, units] of (await i.prefetchUnitBlocks?.(refs, b, o)) ?? []) if (!found.has(ref)) found.set(ref, units);
            return found;
          },
        }
      : {}),
  };
}

export interface IndexEnv {
  ICAEN_DB?: D1Like;
  INDEX_BUCKET?: R2Like;
  ASSETS?: { fetch(req: Request): Promise<Response> };
  /** "1" / "true" to look for shards under index/ in the static assets (off by default: ASSETS only holds noise/heritage/transit). */
  INDEX_ASSETS?: string;
  /** Optional KV namespace: unit lists read from the live Cadastre are stored here and reused (write-through, see kvUnitIndex). */
  UNITS_KV?: KvLike;
}

/** Build the index implied by the Worker bindings (undefined when none are bound => everything stays live). */
export function indexFromEnv(env: IndexEnv, origin: string): PreIndex | undefined {
  const fromAssets = env.ASSETS && /^(1|true)$/i.test(env.INDEX_ASSETS ?? "") ? shardIndex(assetReader(env.ASSETS, origin), { bu: true, remote: true }) : undefined;
  return chainIndexes(
    env.ICAEN_DB ? d1Index(env.ICAEN_DB) : undefined,
    env.INDEX_BUCKET ? shardIndex(r2Reader(env.INDEX_BUCKET), { bu: true, remote: true }) : undefined,
    fromAssets,
    env.UNITS_KV ? kvUnitIndex(env.UNITS_KV) : undefined, // last: a crawled shard, when there is one, is complete
  );
}
