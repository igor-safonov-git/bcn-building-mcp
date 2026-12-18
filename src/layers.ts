// Extra decision layers:
//  - Noise (Barcelona Strategic Noise Map, per façade, keyed by cadastral ref) — prepared file
//  - Heritage protection (Barcelona Catàleg del Patrimoni Arquitectònic) — prepared file
//  - Asbestos roofs (Generalitat census, aggregated per census section) — live Socrata + INE sections
// Prepared files come from `npm run prepare-data` (see scripts/prepare-data.ts). Missing files
// simply disable that layer with an explanatory note.
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { getJson } from "./http.js";
import { cached } from "./cache.js";
import { toUtm, distToPolygon, Ring, pointInRing } from "./geo.js";

const DATA_DIR = process.env.DATA_DIR ?? join(process.cwd(), "data");

function loadJson<T>(name: string): T | undefined {
  const p = join(DATA_DIR, name);
  if (!existsSync(p)) return undefined;
  try {
    return JSON.parse(readFileSync(p, "utf8")) as T;
  } catch {
    return undefined;
  }
}

/** Worker/test injection: layer files fetched from Workers Static Assets, KV or R2 instead of disk. */
export function setLayerData(d: { noise?: unknown; heritage?: unknown }) {
  if (d.noise) noise = normaliseNoise(d.noise as NoiseFile | NoiseFileCompact);
  if (d.heritage) heritage = d.heritage as HeritageFile;
}
export const layersLoaded = () => ({ noise: !!noise, heritage: !!heritage });

// ---------------- noise ----------------
export interface NoiseRecord {
  facades: number;
  ldenMax?: number; // loudest façade, 24h weighted (dBA)
  lnMax?: number; // loudest façade, night
  ldenMin?: number; // quietest façade (often the courtyard side)
  lnMin?: number;
}
interface NoiseFile { source: string; year: string; byRef: Record<string, NoiseRecord> }
/** Compact on-disk form written by prepare-data: [facades, ldenMax, lnMax, ldenMin, lnMin] in tenths of dB (0 = n/a). */
interface NoiseFileCompact { source: string; year: string; fmt: 2; byRef: Record<string, number[]> }
let noise: NoiseFile | undefined | null = null;

export function normaliseNoise(f: NoiseFile | NoiseFileCompact): NoiseFile {
  if (!("fmt" in f) || f.fmt !== 2) return f as NoiseFile;
  const t = (v: number) => (v > 0 ? v / 10 : undefined);
  const byRef: Record<string, NoiseRecord> = {};
  for (const [k, [facades, a, b, c, d]] of Object.entries(f.byRef)) byRef[k] = { facades, ldenMax: t(a), lnMax: t(b), ldenMin: t(c), lnMin: t(d) };
  return { source: f.source, year: f.year, byRef };
}

/** WHO/EU reference points to make the numbers readable. */
export function noiseBand(lden?: number): string | undefined {
  if (lden === undefined) return undefined;
  if (lden < 55) return "quiet (<55 dB Lden)";
  if (lden < 60) return "moderate (55–60)";
  if (lden < 65) return "loud (60–65) — expect closed windows on that side";
  if (lden < 70) return "very loud (65–70)";
  return "extreme (≥70)";
}

export function noiseFor(parcelRef: string) {
  if (noise === null) { const f = loadJson<NoiseFile | NoiseFileCompact>("noise.json"); noise = f ? normaliseNoise(f) : undefined; }
  if (!noise) return { available: false, note: "Noise layer not prepared (run npm run prepare-data). Barcelona city only." };
  const r = noise.byRef[parcelRef.slice(0, 14)];
  if (!r) return { available: true, found: false, note: `No façade noise record for this parcel (${noise.source} ${noise.year}). Barcelona city only.` };
  return {
    available: true,
    found: true,
    source: `${noise.source} ${noise.year}`,
    ...r,
    loudestFacade: noiseBand(r.ldenMax),
    quietestFacade: noiseBand(r.ldenMin),
    note: "Levels at the façade. Ln = night (23–7h); WHO guideline for road traffic: Lden 53, Ln 45.",
  };
}

// ---------------- heritage ----------------
interface HeritageFeature { bbox: [number, number, number, number]; rings: Ring[]; props: Record<string, unknown> }
interface HeritageFile { source: string; crs: "utm31" | "wgs84"; features: HeritageFeature[] }
let heritage: HeritageFile | undefined | null = null;

/**
 * Individual catalogue protection (levels A/B/C/D and "element without level") vs blanket zone overlays
 * ("Conjunt Especial de l'Eixample", conjunt/entorn polygons). The Eixample overlay covers almost every building of the district,
 * so it must not be reported as the building itself being protected.
 * NIVELL codes in the Barcelona catalogue: CPA_01 = A, CPA_02 = B, CPA_03 = C, CPA_09 = element without level (individual);
 * CPA_10 / CPA_11 = protection surroundings, CPA_12 = protected ensemble (zones). Plain letters A–D are accepted too.
 */
export type HeritageKind = "individual" | "zone";
export function heritageKind(props: Record<string, unknown>): { kind: HeritageKind; level?: "A" | "B" | "C" | "D" } {
  const nivell = String(props.NIVELL ?? "").toUpperCase();
  const sub = String(props.SCONJ_DESC ?? props.ELEM_DESCR ?? "");
  const denom = String(props.DENOMIN ?? "");
  const byCode = { CPA_01: "A", CPA_02: "B", CPA_03: "C" }[nivell.slice(0, 6)] as "A" | "B" | "C" | undefined;
  if (/^[ABCD]$/.test(nivell)) return { kind: "individual", level: nivell as "A" | "B" | "C" | "D" };
  if (byCode) return { kind: "individual", level: byCode };
  if (/^CPA_(10|11|12)/.test(nivell) || /conjunt o entorn protegit/i.test(sub) || /^CONJUNT ESPECIAL/i.test(denom)) return { kind: "zone" };
  const m = /\s-\s([ABCD])\s*$/.exec(sub);
  return { kind: "individual", level: m?.[1] as "A" | "B" | "C" | "D" | undefined };
}

export function heritageFor(lat: number, lon: number, bufferM = 12) {
  if (heritage === null) heritage = loadJson<HeritageFile>("heritage.json");
  if (!heritage) return { available: false, note: "Heritage layer not prepared (run npm run prepare-data). Barcelona city only." };
  const h = heritage;
  const p: [number, number] = h.crs === "utm31" ? toUtm(lat, lon) : [lon, lat];
  const buf = h.crs === "utm31" ? bufferM : bufferM / 111000;
  const hits = h.features
    .filter((f) => p[0] >= f.bbox[0] - buf && p[0] <= f.bbox[2] + buf && p[1] >= f.bbox[1] - buf && p[1] <= f.bbox[3] + buf)
    .map((f) => ({ f, d: distToPolygon(p, f.rings), k: heritageKind(f.props) }))
    .filter((x) => x.d <= buf)
    .sort((a, b) => a.d - b.d);
  const dist = (d: number) => Math.round(h.crs === "utm31" ? d : d * 111000);
  // classified BEFORE truncating, so a big zone polygon can never push the building's own record out of the list
  const individual = hits.filter((x) => x.k.kind === "individual").slice(0, 3).map((x) => ({ distanceM: dist(x.d), ...(x.k.level ? { level: x.k.level } : {}), ...x.f.props }));
  const zones = hits
    .filter((x) => x.k.kind === "zone")
    .slice(0, 3)
    .map((x) => ({ name: x.f.props.DENOMIN, type: x.f.props.NDESCR_CA ?? x.f.props.ELEM_DESCR, district: x.f.props.DISTRICTE, distanceM: dist(x.d) }));
  const levels = individual.map((m) => (m as { level?: string }).level).filter((l): l is string => !!l).sort();
  const isProtected = individual.length > 0;
  const note = isProtected
    ? "Individually catalogued element at/next to this point. Levels: A = BCIN (national), B = BCIL (local), C = urbanistic protection (often façade), D = documentary. Façade/window/interior works need heritage approval — check the fitxa."
    : zones.length
      ? `Not individually catalogued (no level A/B/C/D element within ${bufferM} m), but inside a blanket protection zone: ${zones.map((z) => z.name).join("; ")}. Zone rules (e.g. façade/composition criteria) may still apply to works — check the PIU map / planning office.`
      : `No catalogued element within ${bufferM} m of the geocoded point. The point is on the street; check the PIU map for large plots.`;
  return {
    available: true,
    protected: isProtected, // true ONLY for an individually catalogued building/element (A/B/C/D or "sense nivell")
    protectedBuilding: isProtected, // alias of `protected`, explicit name
    ...(levels.length ? { level: levels[0] } : {}), // strongest level found (A is strongest)
    matches: individual,
    zoneOverlay: zones.length > 0, // blanket zone overlay such as "Conjunt Especial de l'Eixample" — NOT building-level protection
    zoneOverlays: zones,
    note,
  };
}

// ---------------- asbestos (census section aggregate) ----------------
const ASBESTOS = "https://analisi.transparenciacatalunya.cat/resource/4hui-un4t.json";
const INE_FEATURES = "https://www.ine.es/geoserver/ogc/features/v1";

interface GeoJsonFeature { properties: Record<string, unknown>; geometry: { type: string; coordinates: unknown } }

async function ineSectionCollection(): Promise<string | undefined> {
  return cached("ine:sections-collection", async () => {
    const j = await getJson<{ collections?: { id: string; title?: string }[] }>(`${INE_FEATURES}/collections?f=json`);
    const ids = (j.collections ?? []).map((c) => c.id).filter((id) => /secc/i.test(id));
    return ids.sort().at(-1); // latest by name, deterministic
  });
}

function polygonsOf(g: GeoJsonFeature["geometry"]): Ring[][] {
  if (g.type === "Polygon") return [g.coordinates as Ring[]];
  if (g.type === "MultiPolygon") return g.coordinates as Ring[][];
  return [];
}

export async function censusSection(lat: number, lon: number): Promise<string | undefined> {
  const coll = await ineSectionCollection();
  if (!coll) return undefined;
  const e = 0.0005;
  const url = `${INE_FEATURES}/collections/${encodeURIComponent(coll)}/items?f=json&limit=20&bbox=${lon - e},${lat - e},${lon + e},${lat + e}`;
  const fc = await getJson<{ features?: GeoJsonFeature[] }>(url);
  for (const f of fc.features ?? []) {
    if (polygonsOf(f.geometry).some((poly) => poly[0] && pointInRing([lon, lat], poly[0]))) {
      const code = Object.entries(f.properties).find(([k, v]) => /^cusec$/i.test(k) && typeof v === "string")?.[1];
      if (typeof code === "string" && /^\d{10}$/.test(code)) return code;
    }
  }
  return undefined;
}

export async function asbestosFor(lat: number, lon: number) {
  const out: Record<string, unknown> = {
    viewer: "https://visors.icgc.cat/fibrociment-cobertes/",
    note: "Census-section aggregate from the Generalitat fibre-cement roof census (roofs > 35 m², remote sensing). It cannot say whether THIS roof has asbestos — open the viewer for that.",
  };
  try {
    const cusec = await censusSection(lat, lon);
    if (!cusec) return { ...out, found: false, reason: "Census section not resolved" };
    const [mun, dist, sec] = [cusec.slice(0, 5), cusec.slice(5, 7), cusec.slice(7, 10)];
    const where = `codi_municipi_ine like '${mun}%' AND districte = '${dist}' AND seccio = '${sec}'`;
    const rows = await getJson<Record<string, string>[]>(`${ASBESTOS}?${new URLSearchParams({ $where: where, $limit: "5" })}`);
    if (!rows.length) return { ...out, found: true, censusSection: cusec, fibreCementElements: 0 };
    const r = rows[0];
    return {
      ...out,
      found: true,
      censusSection: cusec,
      fibreCementElements: Number(r.nombre_elements),
      areaM2: Number(r.area_total),
      tonnes: Number(r.pes_total_t),
    };
  } catch (e) {
    return { ...out, found: false, reason: (e as Error).message };
  }
}
