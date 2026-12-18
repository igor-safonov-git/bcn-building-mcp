// Build-time data preparation for layers that have no live query API.
//   npm run prepare-data            (writes data/noise.json and data/heritage.json)
// Resource URLs are discovered through the Barcelona Open Data CKAN API, so renamed
// files keep working. Each layer is independent: a failure just skips that layer.
import { mkdirSync, writeFileSync, createWriteStream, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import AdmZip from "adm-zip";
import * as shapefile from "shapefile";

const CKAN = "https://opendata-ajuntament.barcelona.cat/data/api/3/action/package_show?id=";
const OUT = process.env.DATA_DIR ?? join(process.cwd(), "data");
mkdirSync(OUT, { recursive: true });

interface CkanResource { name: string; format: string; url: string; last_modified?: string }

async function resources(pkg: string): Promise<CkanResource[]> {
  const r = await fetch(CKAN + pkg);
  if (!r.ok) throw new Error(`CKAN ${pkg}: HTTP ${r.status}`);
  const j = (await r.json()) as { result: { resources: CkanResource[] } };
  return j.result.resources;
}

async function download(url: string, file: string) {
  const r = await fetch(url);
  if (!r.ok || !r.body) throw new Error(`download ${url}: HTTP ${r.status}`);
  await pipeline(Readable.fromWeb(r.body as never), createWriteStream(file));
}

// ---------------- noise ----------------
async function prepareNoise() {
  const res = (await resources("facanes-mapa-estrategic-soroll"))
    .filter((r) => /gpkg/i.test(r.format) || /\.gpkg$/i.test(r.name))
    .sort((a, b) => b.name.localeCompare(a.name)); // newest year first
  if (!res.length) throw new Error("no GPKG resource");
  const pick = res[0];
  const file = join(tmpdir(), "facanes.gpkg");
  console.log(`noise: downloading ${pick.name} …`);
  await download(pick.url, file);

  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  const tables = db.prepare("SELECT table_name FROM gpkg_contents WHERE data_type = 'features'").all() as { table_name: string }[];
  if (!tables.length) throw new Error("no feature table in gpkg");
  const t = tables[0].table_name;
  const cols = (db.prepare(`PRAGMA table_info("${t}")`).all() as { name: string }[]).map((c) => c.name);
  const col = (re: RegExp) => cols.find((c) => re.test(c));
  const cRef = col(/ref.*cadastr|cadastr.*ref/i);
  const cLden = col(/^(\d+\.)?total_lden$/i);
  const cLn = col(/^(\d+\.)?total_ln$/i);
  if (!cRef || !cLden) throw new Error(`columns not found in ${t}: ${cols.join(", ")}`);
  console.log(`noise: table ${t}, columns ${cRef}, ${cLden}, ${cLn ?? "(no Ln)"}`);

  const byRef: Record<string, { facades: number; ldenMax?: number; lnMax?: number; ldenMin?: number; lnMin?: number }> = {};
  const rows = db.prepare(`SELECT "${cRef}" AS ref, "${cLden}" AS lden${cLn ? `, "${cLn}" AS ln` : ""} FROM "${t}"`).all() as {
    ref: string | null; lden: number | null; ln?: number | null;
  }[];
  const r1 = (x: number) => Math.round(x * 10) / 10;
  for (const row of rows) {
    if (!row.ref) continue;
    const ref = String(row.ref).replace(/\s/g, "").toUpperCase().slice(0, 14);
    if (ref.length !== 14) continue;
    const e = (byRef[ref] ??= { facades: 0 });
    e.facades++;
    if (typeof row.lden === "number" && row.lden > 0) {
      e.ldenMax = r1(Math.max(e.ldenMax ?? -Infinity, row.lden));
      e.ldenMin = r1(Math.min(e.ldenMin ?? Infinity, row.lden));
    }
    if (typeof row.ln === "number" && row.ln > 0) {
      e.lnMax = r1(Math.max(e.lnMax ?? -Infinity, row.ln));
      e.lnMin = r1(Math.min(e.lnMin ?? Infinity, row.ln));
    }
  }
  db.close();
  rmSync(file, { force: true });
  const year = pick.name.match(/(19|20)\d{2}/)?.[0] ?? "?";
  // Compact form (~4x smaller): tenths of dB in a fixed 5-int array; layers.ts expands it on load.
  const q = (x?: number) => (x ? Math.round(x * 10) : 0);
  const compact = Object.fromEntries(Object.entries(byRef).map(([k, v]) => [k, [v.facades, q(v.ldenMax), q(v.lnMax), q(v.ldenMin), q(v.lnMin)]]));
  writeFileSync(join(OUT, "noise.json"), JSON.stringify({ source: "Mapa Estratègic de Soroll BCN (façanes)", year, fmt: 2, byRef: compact }));
  console.log(`noise: ${Object.keys(byRef).length} parcels written`);
}

// ---------------- heritage ----------------
// ED50 -> ETRS89 shift for the Barcelona area (approx., metres). Only used if the .prj says ED50.
const ED50_SHIFT: [number, number] = [-93, -207];

async function prepareHeritage() {
  const res = (await resources("patrimoni-arquitectonic-protegit")).find((r) => /shp/i.test(r.format) || /\.shp/i.test(r.name));
  if (!res) throw new Error("no SHP resource");
  const r = await fetch(res.url);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());

  let shp: Buffer | undefined, dbf: Buffer | undefined, prj = "";
  if (buf.subarray(0, 2).toString() === "PK") {
    const zip = new AdmZip(buf);
    const entries = zip.getEntries();
    // choose the largest .shp (main layer)
    const shpEntry = entries.filter((e) => /\.shp$/i.test(e.entryName)).sort((a, b) => b.header.size - a.header.size)[0];
    if (!shpEntry) throw new Error("zip has no .shp");
    const stem = shpEntry.entryName.replace(/\.shp$/i, "");
    shp = shpEntry.getData();
    dbf = entries.find((e) => e.entryName.toLowerCase() === `${stem}.dbf`.toLowerCase())?.getData();
    prj = entries.find((e) => e.entryName.toLowerCase() === `${stem}.prj`.toLowerCase())?.getData().toString() ?? "";
  } else {
    shp = buf; // bare .shp: geometry only
  }

  const ed50 = /ED50|European_Datum_1950/i.test(prj);
  const features: { bbox: [number, number, number, number]; rings: [number, number][][]; props: Record<string, unknown> }[] = [];
  const src = await shapefile.open(shp, dbf, { encoding: "utf-8" });
  let crs: "utm31" | "wgs84" | undefined = /GEOGCS/i.test(prj) && !/PROJCS/i.test(prj) ? "wgs84" : prj ? "utm31" : undefined;

  for (;;) {
    const { done, value } = await src.read();
    if (done) break;
    const g = value.geometry as { type: string; coordinates: unknown } | null;
    if (!g) continue;
    const polys: [number, number][][][] =
      g.type === "Polygon" ? [g.coordinates as [number, number][][]] : g.type === "MultiPolygon" ? (g.coordinates as [number, number][][][]) : [];
    for (const rings0 of polys) {
      if (!crs) crs = Math.abs(rings0[0]?.[0]?.[0] ?? 0) > 1000 ? "utm31" : "wgs84";
      const dec = crs === "utm31" ? 1 : 6;
      const rings = rings0.map((ring) =>
        ring.map(([x, y]) => {
          const [sx, sy] = ed50 ? [x + ED50_SHIFT[0], y + ED50_SHIFT[1]] : [x, y];
          return [Number(sx.toFixed(dec)), Number(sy.toFixed(dec))] as [number, number];
        }),
      );
      const xs = rings[0].map((p) => p[0]);
      const ys = rings[0].map((p) => p[1]);
      const props = Object.fromEntries(
        Object.entries(value.properties ?? {})
          .map(([k, v]) => [k, typeof v === "string" ? v.trim() : v])
          .filter(([, v]) => v !== "" && v !== null && v !== undefined),
      );
      features.push({ bbox: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)], rings, props });
    }
  }
  writeFileSync(join(OUT, "heritage.json"), JSON.stringify({ source: res.name, crs: crs ?? "utm31", ed50Shifted: ed50, features }));
  console.log(`heritage: ${features.length} polygons written (crs ${crs}${ed50 ? ", ED50 shifted" : ""}${dbf ? "" : ", NO attributes"})`);
}

for (const [name, fn] of [["noise", prepareNoise], ["heritage", prepareHeritage]] as const) {
  try {
    await fn();
  } catch (e) {
    console.warn(`${name}: SKIPPED — ${(e as Error).message}`);
  }
}
