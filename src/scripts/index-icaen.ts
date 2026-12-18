// Export the ICAEN energy-certificate register (Socrata j6ii-t3w2) for ONE municipality into pre-indexed form:
//   <out>/icaen/<postcode>.json.gz   residential certificates per postcode  (upload to R2: key icaen/<postcode>.json.gz)
//   <out>/schema.sql                 D1 schema (icaen_certs, bu_parcels)
//   <out>/icaen-NNNN.sql             D1 INSERT batches (20 000 rows per file)      -> wrangler d1 execute <db> --remote --file <out>/icaen-0001.sql
// The Worker then answers cert_number and kWh/CO₂ value searches from D1 / R2 instead of Socrata (see README "Pre-indexing").
//
//   npm run build && node dist/scripts/index-icaen.js [--out index-out] [--municipality Barcelona] [--page 20000]
// SOCRATA_APP_TOKEN raises the rate limit. Barcelona ≈ 500 k rows ≈ 25 requests.
import { mkdirSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { parseArgs } from "node:util";
import { municipalityClause } from "../icaen.js";
import { normMunicipality } from "../preindex.js";

const DATASET = "https://analisi.transparenciacatalunya.cat/resource/j6ii-t3w2.json";

/** Socrata columns kept in the index (a superset of what scoring needs, so `mapRow` works on index rows unchanged). */
export const ICAEN_COLUMNS = [
  "num_cas", "adre_a", "numero", "pis", "porta", "codi_postal", "poblacio", "referencia_cadastral", "any_construccio", "metres_cadastre",
  "us_edifici", "qualificaci_de_consum_d", "energia_prim_ria_no_renovable", "qualificacio_d_emissions", "emissions_de_co2",
  "cost_anual_aproximat_d_energia", "valor_aillaments", "valor_finestres", "informe_ins_tecnica_edifici", "normativa_construcci", "tipus_tramit",
  "energia_calefacci", "emissions_calefacci", "energia_acs", "emissions_acs", "solar_termica", "solar_fotovoltaica", "sistema_biomassa", "energia_geotermica",
  "latitud", "longitud",
  "escala", "data_entrada", "motiu_de_la_certificacio",
] as const;

const REAL = new Set(["energia_prim_ria_no_renovable", "emissions_de_co2", "latitud", "longitud", "metres_cadastre", "cost_anual_aproximat_d_energia", "valor_aillaments", "valor_finestres", "energia_calefacci", "emissions_calefacci", "energia_acs", "emissions_acs"]);
const INT = new Set(["any_construccio"]);

export const SCHEMA_SQL = `-- D1 schema for bcn-building-mcp pre-indexed data (wrangler d1 execute <db> --remote --file schema.sql)
CREATE TABLE IF NOT EXISTS icaen_certs (
${ICAEN_COLUMNS.map((c) => `  ${c} ${REAL.has(c) ? "REAL" : INT.has(c) ? "INTEGER" : "TEXT"}${c === "num_cas" ? " PRIMARY KEY" : ""},`).join("\n")}
  poblacio_norm TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_icaen_value ON icaen_certs (poblacio_norm, energia_prim_ria_no_renovable);
CREATE INDEX IF NOT EXISTS idx_icaen_postcode ON icaen_certs (codi_postal, energia_prim_ria_no_renovable);
CREATE INDEX IF NOT EXISTS idx_icaen_parcel ON icaen_certs (referencia_cadastral);
CREATE TABLE IF NOT EXISTS bu_parcels (
  parcel_ref TEXT PRIMARY KEY,
  year INTEGER, dwellings INTEGER, building_units INTEGER, gross_area_m2 INTEGER, use TEXT,
  south REAL, west REAL, north REAL, east REAL, lat REAL, lon REAL,
  floors_above_ground INTEGER
);
CREATE INDEX IF NOT EXISTS idx_bu_lat_lon ON bu_parcels (lat, lon);
`;

type Row = Record<string, unknown>;
const isResidential = (r: Row) => !r.us_edifici || /habitatge|vivienda|residencial/i.test(String(r.us_edifici));
export const postcodeOf = (r: Row) => String(r.codi_postal ?? "").replace(/\D/g, "").padStart(5, "0");

/** Keep only the indexed columns, typed. Pure. */
export function slimRow(r: Row): Row {
  const out: Row = {};
  for (const c of ICAEN_COLUMNS) {
    const v = r[c];
    if (v === undefined || v === null || v === "") continue;
    out[c] = REAL.has(c) || INT.has(c) ? Number(v) : v;
  }
  return out;
}

/** Group residential rows by postcode (one shard each). Pure. */
export function shardRows(rows: Row[]): Map<string, Row[]> {
  const m = new Map<string, Row[]>();
  for (const r of rows.filter(isResidential)) {
    const pc = postcodeOf(r);
    if (pc.length !== 5) continue;
    m.set(pc, [...(m.get(pc) ?? []), slimRow(r)]);
  }
  return m;
}

const lit = (v: unknown) => (v === undefined || v === null ? "NULL" : typeof v === "number" ? (Number.isFinite(v) ? String(v) : "NULL") : `'${String(v).replace(/'/g, "''")}'`);

/** One multi-row INSERT OR REPLACE statement per `batch` rows. Pure. */
export function insertSql(rows: Row[], batch = 50): string {
  const cols = [...ICAEN_COLUMNS, "poblacio_norm"];
  const out: string[] = [];
  for (let i = 0; i < rows.length; i += batch) {
    const vals = rows.slice(i, i + batch).map((r) => {
      const s = slimRow(r);
      return `(${[...ICAEN_COLUMNS.map((c) => lit(s[c])), lit(normMunicipality(String(r.poblacio ?? "")))].join(",")})`;
    });
    out.push(`INSERT OR REPLACE INTO icaen_certs (${cols.join(",")}) VALUES\n${vals.join(",\n")};`);
  }
  return out.join("\n");
}

async function main() {
  const { values: v } = parseArgs({ options: { out: { type: "string", default: "index-out" }, municipality: { type: "string", default: "Barcelona" }, page: { type: "string", default: "20000" } } });
  const out = v.out!;
  const page = Number(v.page);
  mkdirSync(`${out}/icaen`, { recursive: true });
  writeFileSync(`${out}/schema.sql`, SCHEMA_SQL);
  const where = municipalityClause(v.municipality!);
  const shards = new Map<string, Row[]>();
  let total = 0, file = 0;
  for (let offset = 0; ; offset += page) {
    const p = new URLSearchParams({ $select: ICAEN_COLUMNS.join(","), $where: where, $limit: String(page), $offset: String(offset), $order: "num_cas" });
    if (process.env.SOCRATA_APP_TOKEN) p.set("$$app_token", process.env.SOCRATA_APP_TOKEN);
    const res = await fetch(`${DATASET}?${p}`, { headers: { "User-Agent": "bcn-building-mcp index-icaen" } });
    if (!res.ok) throw new Error(`Socrata HTTP ${res.status}`);
    const rows = (await res.json()) as Row[];
    for (const r of rows) r.poblacio ??= v.municipality;
    for (const [pc, list] of shardRows(rows)) shards.set(pc, [...(shards.get(pc) ?? []), ...list]);
    writeFileSync(`${out}/icaen-${String(++file).padStart(4, "0")}.sql`, insertSql(rows));
    total += rows.length;
    console.log(`  ${total} rows`);
    if (rows.length < page) break;
  }
  for (const [pc, list] of shards) writeFileSync(`${out}/icaen/${pc}.json.gz`, gzipSync(Buffer.from(JSON.stringify(list)), { level: 9 }));
  console.log(`done: ${total} certificates, ${shards.size} postcode shards in ${out}/icaen, ${file} SQL files + schema.sql`);
}

if (process.argv[1]?.endsWith("index-icaen.js")) main().catch((e) => { console.error(e); process.exit(1); });
