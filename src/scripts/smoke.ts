// Live contract check: do the public services still answer in the shape the code parses?
// Every unit test stubs the network, so a renamed ICAEN column or a changed Cadastre response would only show up as silently
// worse results. Run this on a schedule (cron / CI) and after any upstream announcement:
//
//   npm run smoke            exit code 1 when a check fails
//   npm run smoke -- --json
//
// It makes about 8 requests and writes nothing. The pure `check*` functions below are unit-tested; `main` only fetches.
import { parseArgs } from "node:util";
import { SCORING_COLUMNS, mapRow } from "../icaen.js";
import { parseBuildingsGml, parseParcelsGml, parseDnprc, buildingsUrl, parcelsUrl, ParcelFeature, PlotFeature } from "../cadastre.js";
import { bboxAround } from "../geo.js";
import { XMLParser } from "fast-xml-parser";

export interface Check { name: string; ok: boolean; detail: string }
const pass = (name: string, detail: string): Check => ({ name, ok: true, detail });
const fail = (name: string, detail: string): Check => ({ name, ok: false, detail });

/** Columns the finders must be able to read. The first group must be present in a fresh row; the rest only have to be selectable. */
export const ICAEN_REQUIRED = ["num_cas", "adre_a", "numero", "referencia_cadastral", "poblacio", "data_entrada", "latitud", "longitud", "energia_prim_ria_no_renovable", "emissions_de_co2"];

/** ICAEN: the query for the scoring columns answered with rows, and the columns the scoring cannot do without are filled. Pure. */
export function checkIcaen(body: unknown): Check {
  const name = "ICAEN certificates (Socrata j6ii-t3w2)";
  if (!Array.isArray(body)) return fail(name, `not a row list: ${JSON.stringify(body).slice(0, 160)} — a column of SCORING_COLUMNS was probably renamed`);
  if (!body.length) return fail(name, "no rows returned");
  const seen = new Set(body.flatMap((r) => Object.keys(r as object)));
  const missing = ICAEN_REQUIRED.filter((c) => !seen.has(c));
  if (missing.length) return fail(name, `columns missing from ${body.length} rows: ${missing.join(", ")}`);
  const c = mapRow(body[0] as Record<string, unknown>);
  if (c.lat === undefined || c.energyKwhM2 === undefined || !/^\d{4}-\d{2}-\d{2}$/.test(c.registeredAt ?? ""))
    return fail(name, `a row no longer maps cleanly (lat ${c.lat}, kWh ${c.energyKwhM2}, registeredAt ${c.registeredAt})`);
  return pass(name, `${body.length} rows, ${SCORING_COLUMNS.split(",").length} columns selectable`);
}

/** Cadastre buildings layer: features with a 14-char reference, a year, a footprint and dwellings. Pure. */
export function checkBuildings(feats: ParcelFeature[]): Check {
  const name = "Cadastre buildings (wfsBU)";
  if (!feats.length) return fail(name, "no bu:Building feature parsed");
  const share = (f: (p: ParcelFeature) => boolean) => feats.filter(f).length / feats.length;
  const bad = [["year", share((p) => !!p.year)], ["envelope", share((p) => !!p.envelope)], ["dwellings", share((p) => p.dwellings !== undefined)], ["use", share((p) => !!p.use)]].filter(([, s]) => (s as number) < 0.5);
  return bad.length ? fail(name, `${feats.length} features, but mostly without ${bad.map(([k]) => k).join(", ")}`) : pass(name, `${feats.length} features with year / footprint / dwellings / use`);
}

/** Cadastre parcel layer: features with an area and a position in degrees (lat lon). Pure. */
export function checkParcels(plots: PlotFeature[], near: { lat: number; lon: number }): Check {
  const name = "Cadastre parcels (wfsCP)";
  if (!plots.length) return fail(name, "no cp:CadastralParcel feature parsed");
  const placed = plots.filter((p) => p.x !== undefined && p.y !== undefined && Math.abs(p.x - near.lat) < 0.05 && Math.abs(p.y - near.lon) < 0.05);
  if (placed.length < plots.length / 2) return fail(name, `${plots.length} parcels, but only ${placed.length} with a position near the request (axis order or reference point changed?)`);
  if (!plots.some((p) => p.areaM2)) return fail(name, "no parcel carries an area");
  return pass(name, `${plots.length} parcels with area and position`);
}

/** Cadastre unit list: units with floor, use and m². Pure. */
export function checkUnits(r: ReturnType<typeof parseDnprc>, ref: string): Check {
  const name = "Cadastre unit list (Consulta_DNPRC)";
  const units = r.units.length ? r.units : r.list;
  if (!units.length) return fail(name, `no unit for ${ref}${r.errors.length ? `: ${r.errors.join("; ")}` : ""}`);
  const full = units.filter((u) => u.use && u.areaM2);
  return full.length ? pass(name, `${units.length} units for ${ref}, ${full.length} with use and m²`) : fail(name, `${units.length} units for ${ref}, none with use and m² (the list no longer carries <debi>?)`);
}

/** Cadastre ATOM feed: the municipality's zip is still linked under the name the index script looks for. Pure. */
export function checkAtom(feed: string, layer: "BU" | "CP", ine = "08900"): Check {
  const name = `Cadastre ATOM feed (${layer})`;
  const href = new RegExp(`href="([^"]*A\\.ES\\.SDGC\\.${layer}\\.${ine}\\.zip)"`).exec(feed)?.[1];
  return href ? pass(name, href) : fail(name, `no A.ES.SDGC.${layer}.${ine}.zip link in the feed (${feed.length} bytes)`);
}

const SOCRATA = "https://analisi.transparenciacatalunya.cat/resource/j6ii-t3w2.json";
const DNPRC = "https://ovc.catastro.meh.es/OVCServWeb/OVCWcfCallejero/COVCCallejero.svc/rest/Consulta_DNPRC";
const FEEDS = { BU: "https://www.catastro.hacienda.gob.es/INSPIRE/Buildings/08/ES.SDGC.bu.atom_08.xml", CP: "https://www.catastro.hacienda.gob.es/INSPIRE/CadastralParcels/08/ES.SDGC.CP.atom_08.xml" } as const;
/** A residential block in Hostafrancs; the parcel layer answered here on 2026-12-18. */
export const PROBE = { lat: 41.37485, lon: 2.1405 };

async function guard(name: string, run: () => Promise<Check>): Promise<Check> {
  try { return await run(); } catch (e) { return fail(name, `request failed: ${(e as Error).message}`); }
}
const text = async (url: string) => {
  const r = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.text();
};

export async function runSmoke(): Promise<Check[]> {
  const box = bboxAround(PROBE.lat, PROBE.lon, 60);
  let feats: ParcelFeature[] = [];
  const checks: Check[] = [];
  checks.push(await guard("ICAEN certificates (Socrata j6ii-t3w2)", async () => {
    const p = new URLSearchParams({ $select: SCORING_COLUMNS, $where: `latitud between ${box.south} and ${box.north} and longitud between ${box.west} and ${box.east}`, $limit: "25", $order: "num_cas DESC" });
    const r = await fetch(`${SOCRATA}?${p}`, { signal: AbortSignal.timeout(60_000) });
    return checkIcaen(await r.json());
  }));
  checks.push(await guard("Cadastre buildings (wfsBU)", async () => { feats = parseBuildingsGml(await text(buildingsUrl(box))); return checkBuildings(feats); }));
  checks.push(await guard("Cadastre parcels (wfsCP)", async () => checkParcels(parseParcelsGml(await text(parcelsUrl(box))), PROBE)));
  checks.push(await guard("Cadastre unit list (Consulta_DNPRC)", async () => {
    const ref = feats.find((p) => p.use?.startsWith("1_") && (p.dwellings ?? 0) > 3)?.parcelRef ?? "8022810DF2882A";
    const xml = new XMLParser({ ignoreAttributes: true, removeNSPrefix: true, parseTagValue: false });
    return checkUnits(parseDnprc(xml.parse(await text(`${DNPRC}?${new URLSearchParams({ RefCat: ref })}`))), ref);
  }));
  for (const layer of ["BU", "CP"] as const) checks.push(await guard(`Cadastre ATOM feed (${layer})`, async () => checkAtom(await text(FEEDS[layer]), layer)));
  return checks;
}

async function main() {
  const { values: v } = parseArgs({ options: { json: { type: "boolean", default: false } } });
  const checks = await runSmoke();
  if (v.json) console.log(JSON.stringify(checks, null, 2));
  else for (const c of checks) console.log(`${c.ok ? "ok  " : "FAIL"} ${c.name}: ${c.detail}`);
  if (checks.some((c) => !c.ok)) process.exit(1);
}

if (process.argv[1]?.endsWith("smoke.js")) main().catch((e) => { console.error(e); process.exit(1); });
