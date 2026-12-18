// Spanish Cadastre free web services (no key). Docs:
// https://www.catastro.hacienda.gob.es/ws/Webservices_Libres.pdf
// We use the XML /rest/ endpoints (documented) and parse defensively.
//
// Shapes:
//  - one property:   <bico><bi><idbi><rc/></idbi><dt>..<loint/>..</dt><ldt/><debi><luso/><sfc/><ant/></debi></bi>
//  - many properties: <lrcdnp><rcdnp><rc/><dt>..<loint><es/><pt/><pu/></loint>..</dt></rcdnp>...  (no debi)
import { XMLParser } from "fast-xml-parser";
import { getText, Budget, BudgetExceededError } from "./http.js";
import { getPreIndex } from "./preindex.js";
import type { BBox } from "./geo.js";
import { cached, throttle, forget } from "./cache.js";
import { floorCode } from "./findListing.js";

const BASE = "https://ovc.catastro.meh.es/OVCServWeb/OVCWcfCallejero";
const xml = new XMLParser({ ignoreAttributes: true, removeNSPrefix: true, parseTagValue: false });

export const facadePhotoUrl = (ref: string) =>
  `https://ovc.catastro.meh.es/OVCServWeb/OVCWcfLibres/OVCFotoFachada.svc/RecuperarFotoFachadaGet?ReferenciaCatastral=${ref
    .replace(/\s/g, "")
    .toUpperCase()
    .slice(0, 14)}`;

export const sedeUrl = (ref: string) =>
  `https://www1.sedecatastro.gob.es/CYCBienInmueble/OVCListaBienes.aspx?rc1=${ref.slice(0, 7)}&rc2=${ref.slice(7, 14)}`;

export interface CadastreUnit {
  ref: string; // 20-char reference
  stair?: string;
  floor?: string;
  door?: string;
  address?: string;
  street?: string; // "CL LLAGOSTERA" (from the list response)
  portal?: string; // house number, e.g. "8" (from the list response)
  use?: string;
  areaM2?: number;
  yearBuilt?: number;
}

export interface UnitSummary {
  totalUnits: number;
  fetchedUnits: number; // how many unit details were actually retrieved
  residentialUnits: number;
  nonResidentialUnits: number; // parking/storage/commercial units + anything on basement floors
  otherUses: Record<string, number>; // e.g. { "Almacen-Estacionamiento": 40, "Comercial": 2 } (basement flats: "<use> (basement)")
  floors: { floor: string; flats: number; m2Min?: number; m2Median?: number; m2Max?: number }[];
  residentialFloorCount: number;
  typicalFlatsPerFloor?: number;
  m2Median?: number;
  yearBuiltMode?: number;
  truncated: boolean;
  sampled?: boolean; // true when only a capped sample of units was read
  note?: string; // human-readable explanation of sampling/capping
}

export interface CadastreBuilding {
  parcelRef: string; // 14-char
  yearBuilt?: number;
  units: number;
  summary?: UnitSummary;
  unitList?: CadastreUnit[]; // units actually read (with use/area/floor when the Cadastre returned them)
  facadePhoto: string;
  sede: string;
  errors: string[];
}

// ---------- generic helpers ----------
function findAll(node: unknown, key: string, out: unknown[] = []): unknown[] {
  if (Array.isArray(node)) node.forEach((n) => findAll(n, key, out));
  else if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      if (k === key) Array.isArray(v) ? out.push(...v) : out.push(v);
      findAll(v, key, out);
    }
  }
  return out;
}
const first = (node: unknown, key: string) => findAll(node, key)[0];
const asStr = (v: unknown) => (v === undefined || v === null || v === "" ? undefined : String(v).trim());
const asNum = (v: unknown) => {
  const n = Number(String(v ?? "").replace(",", "."));
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

function refFromRc(rc: unknown): string | undefined {
  if (!rc || typeof rc !== "object") return undefined;
  const r = rc as Record<string, unknown>;
  const s = ["pc1", "pc2", "car", "cc1", "cc2"].map((k) => asStr(r[k]) ?? "").join("");
  return s.length >= 14 ? s : undefined;
}

function loint(node: unknown) {
  const l = first(node, "loint") as Record<string, unknown> | undefined;
  return { stair: asStr(l?.es), floor: asStr(l?.pt), door: asStr(l?.pu) };
}

export function parseErrors(doc: unknown): string[] {
  return findAll(doc, "err").map((e) => {
    const o = e as Record<string, unknown>;
    return `${asStr(o.cod) ?? "?"}: ${asStr(o.des) ?? "error"}`;
  });
}

// ---------- coordinates -> parcel ----------
export function parseRccoor(doc: unknown): string | undefined {
  const pc = first(doc, "pc") as Record<string, unknown> | undefined;
  if (!pc) return undefined;
  const s = `${asStr(pc.pc1) ?? ""}${asStr(pc.pc2) ?? ""}`;
  return s.length === 14 ? s : undefined;
}

/** Consulta_CPMRC (reference -> centroid + address). EPSG:4326: xcen = lon, ycen = lat. */
export function parseCpmrc(doc: unknown): { lat?: number; lon?: number; address?: string } {
  const geo = first(doc, "geo") as Record<string, unknown> | undefined;
  const lon = Number(asStr(geo?.xcen));
  const lat = Number(asStr(geo?.ycen));
  const address = asStr(first(doc, "ldt"));
  return Number.isFinite(lat) && Number.isFinite(lon) && lat && lon ? { lat, lon, address } : { address };
}

/** Coordinates + street address of a parcel from its cadastral reference (1 request). */
export async function coordsFromRef(ref: string, budget?: Budget): Promise<{ lat?: number; lon?: number; address?: string; errors: string[] }> {
  const url =
    `${BASE}/COVCCoordenadas.svc/rest/Consulta_CPMRC?` +
    new URLSearchParams({ Provincia: "", Municipio: "", SRS: "EPSG:4326", RefCat: ref.replace(/\s/g, "").toUpperCase().slice(0, 14) });
  const doc = xml.parse(await getText(url, 15000, budget));
  return { ...parseCpmrc(doc), errors: parseErrors(doc) };
}

export async function parcelFromCoords(lat: number, lon: number): Promise<{ ref?: string; errors: string[] }> {
  const url =
    `${BASE}/COVCCoordenadas.svc/rest/Consulta_RCCOOR?` +
    // The WCF /rest/ endpoint names the coordinates CoorX/CoorY (Coordenada_X/_Y give error 76).
    new URLSearchParams({ SRS: "EPSG:4326", CoorX: String(lon), CoorY: String(lat) });
  const doc = xml.parse(await getText(url));
  return { ref: parseRccoor(doc), errors: parseErrors(doc) };
}

// ---------- reference -> data ----------
export function parseDnprc(doc: unknown): { units: CadastreUnit[]; list: CadastreUnit[]; errors: string[] } {
  const errors = parseErrors(doc);
  const units: CadastreUnit[] = [];
  for (const bi of findAll(doc, "bi")) {
    const ref = refFromRc(first(bi, "rc"));
    if (!ref) continue;
    const debi = first(bi, "debi") as Record<string, unknown> | undefined;
    const year = asNum(debi?.ant);
    const dir = first(bi, "dir") as Record<string, unknown> | undefined;
    units.push({
      ref,
      ...loint(bi),
      street: [asStr(dir?.tv), asStr(dir?.nv)].filter(Boolean).join(" ") || undefined,
      portal: asStr(dir?.pnp),
      address: asStr(first(bi, "ldt")),
      use: asStr(debi?.luso),
      areaM2: asNum(debi?.sfc),
      yearBuilt: year && year > 1000 ? year : undefined,
    });
  }
  const list = findAll(doc, "rcdnp")
    .map((r) => {
      const ref = refFromRc(first(r, "rc"));
      if (!ref) return undefined;
      const debi = first(r, "debi") as Record<string, unknown> | undefined; // sometimes present
      const dir = first(r, "dir") as Record<string, unknown> | undefined;
      const street = [asStr(dir?.tv), asStr(dir?.nv)].filter(Boolean).join(" ") || undefined;
      const year = asNum(debi?.ant);
      return { ref, ...loint(r), street, portal: asStr(dir?.pnp), use: asStr(debi?.luso), areaM2: asNum(debi?.sfc), yearBuilt: year && year > 1000 ? year : undefined } as CadastreUnit;
    })
    .filter((u): u is CadastreUnit => !!u);
  return { units, list, errors };
}

// Consulta_DNPRC is read by a string scanner, not the DOM parser: a dense circle means ~35 large answers, which cost
// fast-xml-parser ~0.5 s of CPU (the Worker's free plan allows 10 ms). parseDnprc stays for parsed documents.
const elementRes = new Map<string, RegExp>();
/** `<name>…</name>` with any namespace prefix, capturing the inside; self-closing elements do not match. */
function elementRe(name: string): RegExp {
  let re = elementRes.get(name);
  if (!re) elementRes.set(name, (re = new RegExp(`<(?:[\\w.-]+:)?${name}(?:\\s[^<>]*)?(?<!/)>([\\s\\S]*?)</(?:[\\w.-]+:)?${name}\\s*>`, "g")));
  return re;
}
const elements = (src: string, name: string) => [...src.matchAll(elementRe(name))].map((m) => m[1]);
const element = (src: string | undefined, name: string): string | undefined => {
  if (src === undefined) return undefined;
  const re = elementRe(name);
  re.lastIndex = 0;
  const m = re.exec(src);
  re.lastIndex = 0;
  return m?.[1];
};
const NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unescapeXml = (s: string) =>
  s.includes("&")
    ? s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (whole, e: string) => {
        if (e[0] !== "#") return NAMED_ENTITIES[e];
        const code = e[1] === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1));
        return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
      })
    : s;
/** Text of the first `name` element inside `src`, unescaped and trimmed; undefined when missing or empty. */
const textOf = (src: string | undefined, name: string) => {
  const raw = element(src, name);
  return raw === undefined ? undefined : unescapeXml(raw.trim()).trim() || undefined;
};

/** One `<bi>` or `<rcdnp>` block -> the unit's fields; undefined without a usable reference. */
function unitFromBlock(block: string) {
  const rc = element(block, "rc");
  const ref = ["pc1", "pc2", "car", "cc1", "cc2"].map((k) => textOf(rc, k) ?? "").join("");
  if (ref.length < 14) return undefined;
  const loint = element(block, "loint"), dir = element(block, "dir"), debi = element(block, "debi");
  const year = asNum(textOf(debi, "ant"));
  return {
    ref,
    stair: textOf(loint, "es"), floor: textOf(loint, "pt"), door: textOf(loint, "pu"),
    street: [textOf(dir, "tv"), textOf(dir, "nv")].filter(Boolean).join(" ") || undefined,
    portal: textOf(dir, "pnp"),
    use: textOf(debi, "luso"),
    areaM2: asNum(textOf(debi, "sfc")),
    yearBuilt: year && year > 1000 ? year : undefined,
  };
}

/** The same result as parseDnprc, straight from the XML text. Pure. */
export function parseDnprcXml(rawXml: string): { units: CadastreUnit[]; list: CadastreUnit[]; errors: string[] } {
  const errors = elements(rawXml, "err").map((e) => `${textOf(e, "cod") ?? "?"}: ${textOf(e, "des") ?? "error"}`);
  const units: CadastreUnit[] = [];
  for (const bi of elements(rawXml, "bi")) {
    const u = unitFromBlock(bi);
    if (u) units.push({ ...u, address: textOf(bi, "ldt") });
  }
  const list = elements(rawXml, "rcdnp").map(unitFromBlock).filter((u): u is NonNullable<typeof u> => !!u);
  return { units, list, errors };
}

export const unitListKey = (ref: string) => `dnprc:${ref}`;

/** Consulta_DNPRC, live: every unit of a parcel. No cache, no pre-index. */
export async function fetchUnitList(ref: string, budget?: Budget) {
  const url = `${BASE}/COVCCallejero.svc/rest/Consulta_DNPRC?` + new URLSearchParams({ RefCat: ref });
  // 523-unit buildings take ~20 s to list, so allow 35 s.
  return parseDnprcXml(await getText(url, 35000, budget));
}

export async function queryRef(ref: string, budget?: Budget) {
  const out = await cached(unitListKey(ref), async () => {
    // Pre-indexed unit lists (R2 / assets / local directory) answer without touching the live Cadastre; a miss goes live.
    const idx = getPreIndex();
    if (idx?.unitList && ref.length <= 14) {
      const hit = await idx.unitList(ref, budget).catch((e) => { if (e instanceof BudgetExceededError) throw e; return undefined; });
      if (hit) return hit;
    }
    await throttle();
    const live = await fetchUnitList(ref, budget);
    // Write-through: a store that fills itself in (KV) remembers the list; it is written at the end of the search.
    if (ref.length <= 14 && !live.errors.length) idx?.rememberUnitList?.(ref, live.units.length ? live.units : live.list);
    return live;
  });
  // Only successful answers are worth keeping: an error document must be asked again next time.
  if (out.errors.length && !out.units.length && !out.list.length) forget(unitListKey(ref));
  return out;
}

// ---------- unit summary ----------
const RESIDENTIAL = /residencial|vivienda|habitatge/i;
// Cadastre labels garages as e.g. "Almacen-Estacionamiento.Uso Residencial" — the trailing
// "Uso Residencial" is the *category*, so non-flat uses must be tested first.
const NON_FLAT_USE = /almac[eé]n|estacionamiento|aparcamiento|aparcament|garaje|garatge|parking|trastero|traster|magatzem|comercial|oficina|industrial|hotel|sanitario|deportivo|espect[aá]culo/i;
/** Basement codes: negative numbers (-1, -01), SS/ST/SM/SO/SU, S1, S01, "SÓTANO", "SEMISOTANO". */
export const isBasementFloor = (f?: string) => {
  if (!f) return false;
  const u = f.trim().toUpperCase();
  return /^-\d+$/.test(u) || /^S\d{1,2}$/.test(u) || /^(SS|ST|SM|SO|SU|SB)$/.test(u) || /^SEMI?S[OÓ]TANO|^S[OÓ]TANO|^SOTAN/.test(u);
};
/** A unit counts as a residential flat only if its use is residential, not storage/parking, and not in a basement. */
export const isResidentialFlat = (u: CadastreUnit) =>
  !!u.use && RESIDENTIAL.test(u.use) && !NON_FLAT_USE.test(u.use) && !isBasementFloor(u.floor);
const FLOOR_ORDER = (f: string) => {
  const u = f.toUpperCase();
  const fixed: Record<string, number> = { SS: -2, ST: -1, "-1": -1, BJ: 0, BX: 0, PB: 0, "00": 0, EN: 0.3, PR: 0.6, AT: 90, SA: 91 };
  if (u in fixed) return fixed[u];
  const n = parseInt(u, 10);
  return Number.isNaN(n) ? 50 : n;
};
const median = (xs: number[]) => {
  if (!xs.length) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};
const mode = (xs: number[]) => {
  const c = new Map<number, number>();
  xs.forEach((x) => c.set(x, (c.get(x) ?? 0) + 1));
  return [...c.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0];
};

export function summariseUnits(units: CadastreUnit[], totalUnits: number, note?: string): UnitSummary {
  const res = units.filter(isResidentialFlat);
  const otherUses: Record<string, number> = {};
  for (const u of units) {
    if (isResidentialFlat(u)) continue;
    const key = u.use ? (RESIDENTIAL.test(u.use) && !NON_FLAT_USE.test(u.use) ? `${u.use} (basement)` : u.use) : "unknown use";
    otherUses[key] = (otherUses[key] ?? 0) + 1;
  }

  const byFloor = new Map<string, CadastreUnit[]>();
  for (const u of res) {
    const f = (u.floor ?? "?").toUpperCase();
    byFloor.set(f, [...(byFloor.get(f) ?? []), u]);
  }
  const floors = [...byFloor.entries()]
    .sort((a, b) => FLOOR_ORDER(a[0]) - FLOOR_ORDER(b[0]))
    .map(([floor, us]) => {
      const m2 = us.map((u) => u.areaM2).filter((x): x is number => !!x);
      return { floor, flats: us.length, m2Min: m2.length ? Math.min(...m2) : undefined, m2Median: median(m2), m2Max: m2.length ? Math.max(...m2) : undefined };
    });
  return {
    totalUnits,
    fetchedUnits: units.length,
    residentialUnits: res.length,
    nonResidentialUnits: units.length - res.length,
    otherUses,
    floors,
    residentialFloorCount: floors.length,
    typicalFlatsPerFloor: mode(floors.map((f) => f.flats)),
    m2Median: median(res.map((u) => u.areaM2).filter((x): x is number => !!x)),
    yearBuiltMode: mode(res.map((u) => u.yearBuilt).filter((x): x is number => !!x)),
    truncated: units.length < totalUnits,
    ...(units.length < totalUnits
      ? {
          sampled: true,
          note:
            note ??
            `Sampled ${units.length} of ${totalUnits} units (per-request subrequest cap). Counts cover the sample only; floors/m² are representative, not exhaustive.`,
        }
      : {}),
  };
}

/** Max per-unit Cadastre fetches. Cloudflare Workers allow 50 subrequests per invocation; geocode + RCCOOR +
 * DNPRC(parcel) + ICAEN (1–2) + asbestos (3) ≈ 9, plus retries, so keep ≤ 32 for headroom. */
export const MAX_UNIT_FETCHES = 32;

/** Choose which listed units to fetch: claimed floor first, then round-robin over the other floors
 * (numbered/upper floors before basements & unknown), so a cap still samples every floor. Pure. */
export function pickUnits<T extends { ref: string; floor?: string }>(listed: T[], max: number, claimedFloor?: string): T[] {
  if (listed.length <= max) return [...listed];
  const claimed = claimedFloor ? floorCode(claimedFloor) : undefined;
  const groups = new Map<string, T[]>();
  for (const u of [...listed].sort((a, b) => a.ref.localeCompare(b.ref))) {
    const k = (u.floor ?? "?").toUpperCase();
    groups.set(k, [...(groups.get(k) ?? []), u]);
  }
  const rank = (k: string) => {
    if (claimed && floorCode(k) === claimed) return 0;
    if (isBasementFloor(k)) return 3;
    return /^\d+$/.test(k) && parseInt(k, 10) > 0 ? 1 : 2;
  };
  const keys = [...groups.keys()].sort((a, b) => rank(a) - rank(b) || FLOOR_ORDER(a) - FLOOR_ORDER(b));
  const out: T[] = [];
  // Claimed floor: all of it (up to half the budget); the rest round-robin.
  const cf = keys.filter((k) => rank(k) === 0);
  for (const k of cf) out.push(...groups.get(k)!.splice(0, Math.ceil(max / 2)));
  for (let round = 0; out.length < max; round++) {
    let any = false;
    for (const k of keys) {
      const u = groups.get(k)![0];
      if (!u) continue;
      any = true;
      groups.get(k)!.shift();
      out.push(u);
      if (out.length >= max) break;
    }
    if (!any) break;
  }
  return out;
}

/**
 * Building data for a parcel. With `detail`, fetches each unit (throttled, cached, capped)
 * to summarise residential flats per floor; otherwise fetches just one unit for the year.
 */
export async function buildingFromRef(refIn: string, opts: { detail?: boolean; maxUnits?: number; claimedFloor?: string; budget?: Budget } = {}): Promise<CadastreBuilding> {
  const parcelRef = refIn.replace(/\s/g, "").toUpperCase().slice(0, 14);
  const errors: string[] = [];
  const base = await queryRef(parcelRef, opts.budget);
  errors.push(...base.errors);

  let units: CadastreUnit[] = base.units.length ? base.units : [];
  const listed = base.list;
  // Consulta_DNPRC on a parcel normally returns use/area/year for every unit in the list itself
  // (even for 190-unit buildings), so per-unit calls are only a fallback when `debi` is missing.
  if (!units.length && listed.length && listed.every((u) => u.use !== undefined || u.areaM2 !== undefined)) units = [...listed];
  const totalUnits = base.units.length || listed.length;

  let sampleNote: string | undefined;
  if (!units.length && listed.length) {
    const max = opts.detail ? Math.min(opts.maxUnits ?? MAX_UNIT_FETCHES, MAX_UNIT_FETCHES) : 1;
    // One-unit mode prefers a flat-looking (numbered) floor; detail mode samples across floors.
    const order = opts.detail
      ? pickUnits(listed, max, opts.claimedFloor)
      : [...listed].sort((a, b) => {
          const fa = /^\d+$/.test(a.floor ?? "") ? 0 : 1;
          const fb = /^\d+$/.test(b.floor ?? "") ? 0 : 1;
          return fa - fb || a.ref.localeCompare(b.ref);
        });
    for (const u of order.slice(0, max)) {
      try {
        const d = await queryRef(u.ref, opts.budget);
        const got = d.units[0];
        if (got) units.push({ ...u, ...got, floor: got.floor ?? u.floor, door: got.door ?? u.door });
        errors.push(...d.errors);
      } catch (e) {
        errors.push(`unit ${u.ref}: ${(e as Error).message}`);
      }
    }
    if (opts.detail && units.length < listed.length) {
      const cf = opts.claimedFloor ? ` Claimed floor ${opts.claimedFloor} was read first.` : "";
      sampleNote = `Read ${units.length} of ${listed.length} units (capped at ${max} to stay under Cloudflare's 50-subrequest limit; every floor sampled round-robin).${cf} Unit counts are for the sample only; per-floor m² are representative.`;
    }
  }

  const summary = opts.detail ? summariseUnits(units, totalUnits, sampleNote) : undefined;
  const yearBuilt = summary?.yearBuiltMode ?? units.find((u) => u.yearBuilt)?.yearBuilt;
  return { parcelRef, yearBuilt, units: totalUnits, summary, unitList: units, facadePhoto: facadePhotoUrl(parcelRef), sede: sedeUrl(parcelRef), errors };
}

/** Just the Cadastre year for a parcel (cheap; 1–2 calls, cached). */
export async function cadastreYear(parcelRef: string, budget?: Budget): Promise<number | undefined> {
  return (await buildingFromRef(parcelRef, { budget })).yearBuilt;
}

// ---------- INSPIRE WFS: buildings by bounding box ----------
// https://ovc.catastro.meh.es/INSPIRE/wfsBU.aspx  (GetFeature, typenames=bu:Building, EPSG:4326 bbox in lat,lon order)
// One feature per parcel: year of construction, dwellings, building units, gross floor area, current use.
// numberOfFloorsAboveGround is NOT populated for bu:Building (it only exists on bu:BuildingPart, which is ~3x
// heavier), so floor counts come later from Consulta_DNPRC of the shortlisted parcels.
const WFS_BU = "https://ovc.catastro.meh.es/INSPIRE/wfsBU.aspx";

export interface ParcelFeature {
  parcelRef: string; // 14 chars
  year?: number; // dateOfConstruction
  dwellings?: number;
  buildingUnits?: number;
  grossAreaM2?: number;
  use?: string; // e.g. "1_residential"
  envelope?: BBox;
  lat?: number; // envelope centre
  lon?: number;
  distanceM?: number; // set by the caller (pin -> envelope centre)
  /** Highest numberOfFloorsAboveGround of the parcel's building parts. Only in the pre-index (the live WFS leaves it out). */
  floorsAboveGround?: number;
}

/** A cadastral parcel with no building on it (INSPIRE "CP" layer minus the "BU" layer): where a new-build may be going up. */
export interface VacantPlot {
  parcelRef: string; // 14 chars
  areaM2?: number;
  lat: number;
  lon: number;
}

const tagRe = (name: string) => new RegExp(`<${name}[^>]*>([^<]*)</${name}>`);
const DWELLINGS_RE = tagRe("bu-ext2d:numberOfDwellings");
const BUILDING_UNITS_RE = tagRe("bu-ext2d:numberOfBuildingUnits");
const CURRENT_USE_RE = tagRe("bu-ext2d:currentUse");
const tag = (block: string, re: RegExp) => re.exec(block)?.[1].trim();
const intOf = (v?: string) => {
  const n = v ? parseInt(v, 10) : NaN;
  return Number.isFinite(n) ? n : undefined;
};

/** Parse a wfsBU GetFeature response (regex scan: payloads are 1–4 MB, a DOM parse would be wasteful). Pure. */
export function parseBuildingsGml(gml: string): ParcelFeature[] {
  const out: ParcelFeature[] = [];
  for (const block of gml.split("<bu-ext2d:Building ").slice(1)) {
    const id = /gml:id="ES\.SDGC\.BU\.([0-9A-Z]{14})"/.exec(block)?.[1];
    if (!id) continue;
    const lo = /<gml:lowerCorner>\s*([\d.+-]+)\s+([\d.+-]+)\s*<\/gml:lowerCorner>/.exec(block);
    const up = /<gml:upperCorner>\s*([\d.+-]+)\s+([\d.+-]+)\s*<\/gml:upperCorner>/.exec(block);
    const envelope = lo && up ? { south: +lo[1], west: +lo[2], north: +up[1], east: +up[2] } : undefined;
    const yr = /<bu-core2d:dateOfConstruction>[\s\S]*?<bu-core2d:beginning>(\d{4})/.exec(block)?.[1];
    const area = /<bu-ext2d:value[^>]*>([\d.]+)<\/bu-ext2d:value>/.exec(block)?.[1];
    out.push({
      parcelRef: id,
      year: yr ? +yr : undefined,
      dwellings: intOf(tag(block, DWELLINGS_RE)),
      buildingUnits: intOf(tag(block, BUILDING_UNITS_RE)),
      grossAreaM2: area ? Math.round(+area) : undefined,
      use: tag(block, CURRENT_USE_RE),
      envelope,
      lat: envelope ? (envelope.south + envelope.north) / 2 : undefined,
      lon: envelope ? (envelope.west + envelope.east) / 2 : undefined,
    });
  }
  return out;
}

export function buildingsUrl(b: BBox): string {
  const bbox = [b.south, b.west, b.north, b.east].map((x) => x.toFixed(6)).join(",");
  return `${WFS_BU}?service=wfs&version=2.0.0&request=GetFeature&typenames=bu:Building&srsName=EPSG:4326&bbox=${bbox}`;
}

export const WFS_RETRY_BACKOFF_MS = 400;

/** One WFS request (one subrequest unless cached). The WFS is slow (≈10 s per 150 m, ≈30 s per 330 m), hence the long timeout. */
export async function fetchBuildings(b: BBox, budget?: Budget, opts: { edge?: boolean } = {}): Promise<ParcelFeature[]> {
  const idx = getPreIndex();
  if (idx?.buildingsInBBox) {
    const hit = await idx.buildingsInBBox(b, budget).catch((e) => { if (e instanceof BudgetExceededError) throw e; return undefined; });
    if (hit) return hit; // pre-indexed tiles (D1 / R2 / assets); a miss goes to the live WFS below
  }
  const url = buildingsUrl(b);
  return cached(`wfsbu:${url}`, async () => {
    // One retry (400 ms back-off) on transient 5xx such as HTTP 520; charged to the budget. Kept at 1 because tiles are slow
    // and the subrequest budget is what limits how many parcels get examined afterwards (radius mode gives a failed tile one
    // more round). A 70 s timeout is not retried.
    const text = await getText(url, 70000, budget, { maxRetries: 1, backoffMs: WFS_RETRY_BACKOFF_MS, retryTimeouts: false });
    if (text.includes("<ExceptionReport")) throw new Error(`Cadastre WFS: ${/CDATA\[(.*?)\]\]/.exec(text)?.[1] ?? "exception"}`);
    return parseBuildingsGml(text);
  }, { budget: opts.edge === false ? undefined : budget });
}

// ---------- INSPIRE WFS: cadastral parcels by bounding box (new-build plots) ----------
// https://ovc.catastro.meh.es/INSPIRE/wfsCP.aspx  (GetFeature, typenames=cp:CadastralParcel). One feature per parcel with
// its area and a reference point. Only requested for new-build listings: a plot under construction has no bu:Building yet.
const WFS_CP = "https://ovc.catastro.meh.es/INSPIRE/wfsCP.aspx";

export interface PlotFeature { parcelRef: string; areaM2?: number; x?: number; y?: number }

/**
 * Parse a wfsCP GetFeature response / ATOM cadastralparcel.gml (regex scan). x, y are the reference point as written in the file
 * (lat lon for EPSG:4326, easting northing for the UTM ATOM files); without a reference point, the mean of the outline. Pure.
 */
export function parseParcelsGml(gml: string): PlotFeature[] {
  const out: PlotFeature[] = [];
  for (const block of gml.split(/<cp:CadastralParcel[\s>]/).slice(1)) {
    const id = /ES\.SDGC\.CP\.([0-9A-Z]{14})\b/.exec(block)?.[1] ?? /<cp:nationalCadastralReference>\s*([0-9A-Z]{14})\s*</.exec(block)?.[1];
    if (!id) continue;
    const area = /<cp:areaValue[^>]*>\s*([\d.]+)\s*</.exec(block)?.[1];
    const ref = /<cp:referencePoint>[\s\S]*?<gml:pos[^>]*>\s*([\d.+-]+)\s+([\d.+-]+)/.exec(block);
    let x = ref ? +ref[1] : undefined, y = ref ? +ref[2] : undefined;
    if (x === undefined) {
      const nums = (/<gml:posList[^>]*>([^<]+)</.exec(block)?.[1] ?? "").trim().split(/\s+/).map(Number).filter(Number.isFinite);
      if (nums.length >= 6) {
        const n = Math.floor(nums.length / 2);
        x = nums.filter((_, i) => i % 2 === 0).slice(0, n).reduce((a, b) => a + b, 0) / n;
        y = nums.filter((_, i) => i % 2 === 1).slice(0, n).reduce((a, b) => a + b, 0) / n;
      }
    }
    out.push({ parcelRef: id, areaM2: area ? Math.round(+area) : undefined, x, y });
  }
  return out;
}

export function parcelsUrl(b: BBox): string {
  const bbox = [b.south, b.west, b.north, b.east].map((x) => x.toFixed(6)).join(",");
  return `${WFS_CP}?service=wfs&version=2.0.0&request=GetFeature&typenames=cp:CadastralParcel&srsName=EPSG:4326&bbox=${bbox}`;
}

/**
 * Plots without a building inside the bbox: from the pre-index when it has them, else one live wfsCP request minus the parcels
 * that `built` (refs from the buildings layer) already covers. Charged to the budget.
 */
export async function fetchVacantPlots(b: BBox, built: Set<string>, budget?: Budget): Promise<VacantPlot[]> {
  const idx = getPreIndex();
  if (idx?.vacantPlotsInBBox) {
    const hit = await idx.vacantPlotsInBBox(b, budget).catch((e) => { if (e instanceof BudgetExceededError) throw e; return undefined; });
    if (hit) return hit.filter((p) => !built.has(p.parcelRef));
  }
  const url = parcelsUrl(b);
  const all = await cached(`wfscp:${url}`, async () => {
    const text = await getText(url, 70000, budget, { maxRetries: 1, backoffMs: WFS_RETRY_BACKOFF_MS, retryTimeouts: false });
    if (text.includes("<ExceptionReport")) throw new Error(`Cadastre WFS (parcels): ${/CDATA\[(.*?)\]\]/.exec(text)?.[1] ?? "exception"}`);
    return parseParcelsGml(text);
  });
  return all
    .filter((p) => !built.has(p.parcelRef) && p.x !== undefined && p.y !== undefined)
    .map((p) => ({ parcelRef: p.parcelRef, areaM2: p.areaM2, lat: p.x!, lon: p.y! }));
}
