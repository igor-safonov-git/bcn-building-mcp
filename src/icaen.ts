// ICAEN energy-certificate register, published as open data on the
// Generalitat's Socrata portal (dataset j6ii-t3w2). No key needed for light use;
// set SOCRATA_APP_TOKEN to raise rate limits.
import { getJson, Budget } from "./http.js";
import { distanceM, bboxAround } from "./geo.js";
import { getPreIndex } from "./preindex.js";
import { cached } from "./cache.js";

const DATASET = "https://analisi.transparenciacatalunya.cat/resource/j6ii-t3w2.json";

export interface EnergyCert {
  id?: string;
  address?: string;
  floor?: string;
  door?: string;
  stair?: string;
  /** Date the certificate entered the register (data_entrada), ISO yyyy-mm-dd. */
  registeredAt?: string;
  /** motiu_de_la_certificacio: why it was issued (sale, rental, new build, ...). */
  reason?: string;
  municipality?: string;
  postalCode?: string;
  cadastralRef?: string;
  yearBuilt?: number;
  areaM2?: number;
  use?: string;
  energyLetter?: string; // non-renewable primary energy rating A–G
  energyKwhM2?: number;
  co2Letter?: string;
  co2KgM2?: number;
  annualCostEur?: number;
  facadeU?: number; // W/m²K, measured average of walls
  windowU?: number;
  iteCertificate?: string; // ITE certificate code, if the certifier entered it
  standard?: string;
  procedure?: string;
  lat?: number; // latitud / longitud columns (numeric); used for radius searches
  lon?: number;
  distanceM?: number; // set by certsInRadius
  // Energy-system clues (primary non-renewable kWh/m²·year and kgCO₂/m²·year per use); see heating.ts
  heatingKwh?: number;
  heatingCo2?: number;
  acsKwh?: number;
  acsCo2?: number;
  solarThermal?: boolean;
  solarPv?: boolean;
  biomass?: boolean;
  geothermal?: boolean;
}

const num = (v: unknown) => {
  if (v === undefined || v === null || v === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
};
const yes = (v: unknown) => (typeof v === "string" ? /^(si|sí|yes|true)$/i.test(v.trim()) : v === true ? true : undefined);
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

export function mapRow(r: Record<string, unknown>): EnergyCert {
  return {
    id: str(r.num_cas),
    address: [str(r.adre_a), str(r.numero)].filter(Boolean).join(" ") || undefined,
    floor: str(r.pis),
    door: str(r.porta),
    stair: str(r.escala),
    registeredAt: str(r.data_entrada)?.slice(0, 10),
    reason: str(r.motiu_de_la_certificacio),
    municipality: str(r.poblacio),
    postalCode: str(r.codi_postal),
    cadastralRef: str(r.referencia_cadastral),
    yearBuilt: num(r.any_construccio),
    areaM2: num(r.metres_cadastre),
    use: str(r.us_edifici),
    energyLetter: str(r.qualificaci_de_consum_d),
    energyKwhM2: num(r.energia_prim_ria_no_renovable),
    co2Letter: str(r.qualificacio_d_emissions),
    co2KgM2: num(r.emissions_de_co2),
    annualCostEur: num(r.cost_anual_aproximat_d_energia),
    facadeU: num(r.valor_aillaments),
    windowU: num(r.valor_finestres),
    iteCertificate: str(r.informe_ins_tecnica_edifici),
    standard: str(r.normativa_construcci),
    procedure: str(r.tipus_tramit),
    lat: num(r.latitud),
    lon: num(r.longitud),
    heatingKwh: num(r.energia_calefacci),
    heatingCo2: num(r.emissions_calefacci),
    acsKwh: num(r.energia_acs),
    acsCo2: num(r.emissions_acs),
    solarThermal: yes(r.solar_termica),
    solarPv: yes(r.solar_fotovoltaica),
    biomass: yes(r.sistema_biomassa),
    geothermal: yes(r.energia_geotermica),
  };
}

function soql(where: string, limit: number) {
  const p = new URLSearchParams({ $where: where, $limit: String(limit), $order: "num_cas DESC" });
  if (process.env.SOCRATA_APP_TOKEN) p.set("$$app_token", process.env.SOCRATA_APP_TOKEN);
  return `${DATASET}?${p}`;
}

/** Certificates whose cadastral reference starts with the 14-char parcel ref. */
export async function certsByParcel(parcelRef: string, limit = 50): Promise<EnergyCert[]> {
  const safe = parcelRef.replace(/[^0-9A-Z]/gi, "").slice(0, 14).toUpperCase();
  if (safe.length !== 14) return [];
  const rows = await getJson<Record<string, unknown>[]>(soql(`starts_with(referencia_cadastral, '${safe}')`, limit));
  return rows.map(mapRow);
}

/** Fallback: certificates within `radiusM` of a point. */
export async function certsNear(lat: number, lon: number, radiusM = 25, limit = 50): Promise<EnergyCert[]> {
  // `georeferencia` is a text column in this dataset, so within_circle() fails (HTTP 400).
  // Use the numeric latitud/longitud columns: bounding box in SoQL, then exact circle filter.
  const r = Math.round(radiusM);
  const dLat = r / 111_320;
  const dLon = r / (111_320 * Math.max(0.1, Math.cos((lat * Math.PI) / 180)));
  const where =
    `latitud between ${(lat - dLat).toFixed(6)} and ${(lat + dLat).toFixed(6)} and ` +
    `longitud between ${(lon - dLon).toFixed(6)} and ${(lon + dLon).toFixed(6)}`;
  const rows = await getJson<Record<string, unknown>[]>(soql(where, Math.min(1000, Math.max(limit * 4, 200))));
  const dist = (row: Record<string, unknown>) => {
    const la = Number(row.latitud), lo = Number(row.longitud);
    if (!Number.isFinite(la) || !Number.isFinite(lo)) return Infinity;
    const x = (lo - lon) * 111_320 * Math.cos((lat * Math.PI) / 180);
    const y = (la - lat) * 111_320;
    return Math.hypot(x, y);
  };
  return rows.filter((row) => dist(row) <= r).slice(0, limit).map(mapRow);
}

const ORDER = "ABCDEFG";
export function summarise(certs: EnergyCert[]) {
  const letters = certs.map((c) => c.energyLetter?.toUpperCase()).filter((l): l is string => !!l && ORDER.includes(l));
  const dist: Record<string, number> = {};
  for (const l of letters) dist[l] = (dist[l] ?? 0) + 1;
  const sorted = [...letters].sort();
  const median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : undefined;
  const itecodes = [...new Set(certs.map((c) => c.iteCertificate).filter(Boolean))];
  return { count: certs.length, letterDistribution: dist, medianLetter: median, iteCertificateCodes: itecodes };
}
export const letterScore = (l?: string) => (l && ORDER.includes(l) ? ORDER.indexOf(l) : undefined);

// Columns needed for scoring (keeps the response small for radius searches).
export const SCORING_COLUMNS = [
  "num_cas", "adre_a", "numero", "pis", "porta", "codi_postal", "poblacio", "referencia_cadastral", "any_construccio",
  "metres_cadastre", "us_edifici", "qualificaci_de_consum_d", "energia_prim_ria_no_renovable", "qualificacio_d_emissions",
  "emissions_de_co2", "latitud", "longitud",
  "energia_calefacci", "emissions_calefacci", "energia_acs", "emissions_acs", "solar_termica", "solar_fotovoltaica", "sistema_biomassa", "energia_geotermica",
  "informe_ins_tecnica_edifici",
  "escala", "data_entrada", "motiu_de_la_certificacio",
].join(",");

export interface RadiusCerts {
  certs: EnergyCert[]; // residential certificates within the radius, with distanceM set
  requests: number;
  truncated: boolean; // true if the row cap was hit (very dense area)
}

/**
 * Certificates within `radiusM` of a point. The dataset's `georeferencia` column is text, so
 * within_circle()/within_box() are rejected (HTTP 400); `latitud`/`longitud` are numeric, so we
 * query a lat/lon bounding box and apply the exact circle filter locally.
 * `extraWhere` lets callers add street/municipality clauses (street + radius mode).
 */
/** Successful register pages are kept in memory (6 h), so a repeat search survives an upstream hiccup and costs nothing. */
export const icaenRows = (url: string, budget?: Budget) => cached(`icaen:${url}`, () => getJson<Record<string, unknown>[]>(url, 30000, budget));

export async function certsInRadius(
  lat: number,
  lon: number,
  radiusM: number,
  opts: { extraWhere?: string; budget?: Budget; pageSize?: number; maxPages?: number } = {},
): Promise<RadiusCerts> {
  const b = bboxAround(lat, lon, radiusM);
  const where =
    `latitud between ${b.south.toFixed(6)} and ${b.north.toFixed(6)} and ` +
    `longitud between ${b.west.toFixed(6)} and ${b.east.toFixed(6)}` +
    (opts.extraWhere ? ` AND ${opts.extraWhere}` : "");
  const pageSize = opts.pageSize ?? 5000;
  const maxPages = opts.maxPages ?? 2;
  const rows: Record<string, unknown>[] = [];
  let requests = 0;
  let truncated = false;
  for (let page = 0; page < maxPages; page++) {
    const p = new URLSearchParams({
      $select: SCORING_COLUMNS,
      $where: where,
      $limit: String(pageSize),
      $offset: String(page * pageSize),
      $order: "num_cas",
    });
    if (process.env.SOCRATA_APP_TOKEN) p.set("$$app_token", process.env.SOCRATA_APP_TOKEN);
    requests++;
    const got = await icaenRows(`${DATASET}?${p}`, opts.budget);
    rows.push(...got);
    if (got.length < pageSize) break;
    if (page === maxPages - 1) truncated = true;
  }
  const certs: EnergyCert[] = [];
  for (const r of rows) {
    const c = mapRow(r);
    if (c.lat === undefined || c.lon === undefined) continue;
    const d = distanceM(lat, lon, c.lat, c.lon);
    if (d > radiusM) continue;
    if (c.use && !/habitatge|vivienda|residencial/i.test(c.use)) continue;
    certs.push({ ...c, distanceM: Math.round(d) });
  }
  return { certs, requests, truncated };
}

// ---------- direct lookups: certificate number and value-only search ----------
// Verified against the live dataset (j6ii-t3w2): num_cas, codi_postal, poblacio are TEXT columns;
// energia_prim_ria_no_renovable (kWh/m², note the real spelling), emissions_de_co2 and latitud/longitud are NUMBER columns.

/** Search tolerance for a kWh/m² or CO₂ figure: ±2 %, but never tighter than ±0.05. */
export const valueTolerance = (v: number) => Math.max(0.05, Math.abs(v) * 0.02);

/** Normalise a certificate number for an exact match: trim, drop inner whitespace/quotes, upper-case. */
export function normaliseCertNumber(raw: string): string {
  return raw.replace(/[^0-9A-Za-z_-]/g, "").toUpperCase();
}

/** 5-digit postcodes from a comma/space separated list. */
export function parsePostcodes(raw?: string): string[] {
  return (raw ?? "").split(/[,\s]+/).map((p) => p.replace(/\D/g, "")).filter((p) => p.length === 5);
}

/** `upper(poblacio) like 'B_RC_L_N_'`-style accent-tolerant municipality filter (vowels become wildcards). */
export function municipalityClause(municipality: string): string {
  const base = municipality.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase().replace(/['%]/g, "_").trim();
  return `upper(poblacio) like '${base.replace(/[AEIOU]/g, "_")}'`;
}

/** SoQL `$where` for an exact (case-insensitive) certificate-number match. */
export function buildCertWhere(certNumber: string): string {
  const n = normaliseCertNumber(certNumber);
  if (!n) throw new Error("cert_number is empty");
  return `upper(num_cas) = '${n}'`;
}

export interface ValueQuery {
  energyKwhM2?: number;
  co2KgM2?: number;
  municipality?: string;
  postalCode?: string;
}

/** SoQL `$where` filtering on numeric kWh/m² and/or CO₂ (±2 % / ±0.05 min) within a municipality and optional postcodes. */
export function buildValueWhere(q: ValueQuery): string {
  const parts: string[] = [];
  const between = (col: string, v: number) => {
    const t = valueTolerance(v);
    return `${col} between ${(v - t).toFixed(2)} and ${(v + t).toFixed(2)}`;
  };
  if (q.energyKwhM2 !== undefined) parts.push(between("energia_prim_ria_no_renovable", q.energyKwhM2));
  if (q.co2KgM2 !== undefined) parts.push(between("emissions_de_co2", q.co2KgM2));
  if (!parts.length) throw new Error("energy_kwh_m2 or co2_kg_m2 is required for a value search");
  parts.push(municipalityClause(q.municipality?.trim() || "Barcelona"));
  const pcs = parsePostcodes(q.postalCode);
  if (pcs.length) parts.push(`codi_postal in (${pcs.map((p) => `'${p}'`).join(", ")})`);
  return parts.join(" AND ");
}

const isResidential = (c: EnergyCert) => !c.use || /habitatge|vivienda|residencial/i.test(c.use);

async function fetchPages(where: string, budget: Budget | undefined, pageSize: number, maxPages: number) {
  const rows: Record<string, unknown>[] = [];
  let truncated = false;
  let requests = 0;
  for (let page = 0; page < maxPages; page++) {
    const p = new URLSearchParams({ $select: SCORING_COLUMNS, $where: where, $limit: String(pageSize), $offset: String(page * pageSize), $order: "num_cas" });
    if (process.env.SOCRATA_APP_TOKEN) p.set("$$app_token", process.env.SOCRATA_APP_TOKEN);
    requests++;
    const got = await getJson<Record<string, unknown>[]>(`${DATASET}?${p}`, 30000, budget);
    rows.push(...got);
    if (got.length < pageSize) break;
    if (page === maxPages - 1) truncated = true;
  }
  return { rows, truncated, requests };
}

/** Certificates with exactly this registration number (`num_cas`). Not filtered by use: a direct hit is returned as-is. */
export async function certsByNumber(certNumber: string, budget?: Budget): Promise<EnergyCert[]> {
  const where = buildCertWhere(certNumber); // validates the number first
  const idx = getPreIndex();
  if (idx?.certRowsByNumber) {
    const rows = await idx.certRowsByNumber(normaliseCertNumber(certNumber), budget).catch(() => undefined);
    if (rows?.length) return rows.map(mapRow); // a miss falls through to the live register (the index may be older)
  }
  const { rows } = await fetchPages(where, budget, 50, 1);
  return rows.map(mapRow);
}

/** Residential certificates whose kWh/m² and/or CO₂ match, in a municipality / postcodes. */
export async function certsByValue(q: ValueQuery, opts: { budget?: Budget; pageSize?: number; maxPages?: number } = {}) {
  const where = buildValueWhere(q); // validates the query first
  const idx = getPreIndex();
  if (idx?.certRowsByValue) {
    const range = (v?: number) => (v === undefined ? undefined : ([v - valueTolerance(v), v + valueTolerance(v)] as [number, number]));
    const hit = await idx
      .certRowsByValue({ kwh: range(q.energyKwhM2), co2: range(q.co2KgM2), municipality: q.municipality?.trim() || "Barcelona", postcodes: parsePostcodes(q.postalCode) }, opts.budget)
      .catch(() => undefined);
    if (hit) return { certs: hit.rows.map(mapRow).filter(isResidential), truncated: hit.truncated, requests: 0 };
  }
  const { rows, truncated, requests } = await fetchPages(where, opts.budget, opts.pageSize ?? 5000, opts.maxPages ?? 2);
  return { certs: rows.map(mapRow).filter(isResidential), truncated, requests };
}

// ---------- certificate housekeeping ----------
/**
 * A certificate filed for the whole building (14-character parcel reference, no floor): its area is the building's, so it must
 * not be compared with one flat's m² or floor. Its energy figures still count (new blocks are often advertised with them).
 */
export const isWholeBuildingCert = (c: EnergyCert) => !c.floor && !c.door && (c.cadastralRef?.replace(/\s/g, "").length ?? 20) <= 14;

/**
 * One certificate per unit: a flat re-certified (or entered twice, "7è 2a" and "7 2" two days apart) keeps only its newest row.
 * Units are told apart by the 20-character cadastral reference; rows without one are all kept. Order is preserved. Pure.
 */
export function latestPerUnit<T extends { cert: EnergyCert }>(rows: T[]): T[] {
  const best = new Map<string, T>();
  for (const r of rows) {
    const ref = r.cert.cadastralRef?.replace(/\s/g, "").toUpperCase();
    if (!ref || ref.length < 18) continue;
    const have = best.get(ref);
    if (!have || (r.cert.registeredAt ?? "") > (have.cert.registeredAt ?? "")) best.set(ref, r);
  }
  return rows.filter((r) => {
    const ref = r.cert.cadastralRef?.replace(/\s/g, "").toUpperCase();
    return !ref || ref.length < 18 || best.get(ref) === r;
  });
}

/** Days from the certificate's registration to the listing date (today when the listing date is unknown). Pure given `now`. */
export function daysBeforeListing(registeredAt: string | undefined, listedDate: string | undefined, now = Date.now()): number | undefined {
  const reg = registeredAt ? Date.parse(registeredAt) : NaN;
  if (!Number.isFinite(reg)) return undefined;
  const ref = listedDate ? Date.parse(listedDate) : now;
  return Number.isFinite(ref) ? Math.round((ref - reg) / 86_400_000) : undefined;
}
