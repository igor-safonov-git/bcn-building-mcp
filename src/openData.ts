// Live lookups (cached, budgeted, best effort) in Barcelona's Open Data BCN CKAN datastore:
//  - Registre HUT: "Habitatges d'ús turístic" (≈10 700 registered tourist flats, with street, number and coordinates);
//  - "Cens de locals en planta baixa d'activitat econòmica" (≈44 000 ground-floor premises, keyed by 14-char parcel ref).
// Plus ITE / elevator helpers: no public ITE or lift registry is reachable as open data (probed: Generalitat Socrata and Open Data BCN
// publish none), so `iteStatus` reads the ICAEN `informe_ins_tecnica_edifici` code and `elevatorLikelihood` is a Cadastre heuristic.
// Every function degrades to `undefined` (never throws) on network errors or when the budget is exhausted, so callers can
// add a warning and carry on.
import { getText, Budget, BudgetExceededError } from "./http.js";
import { cached, throttle } from "./cache.js";
import { deaccent } from "./findListing.js";
import type { BBox } from "./geo.js";
import type { EnergyCert } from "./icaen.js";

const SQL_API = "https://opendata-ajuntament.barcelona.cat/data/api/action/datastore_search_sql";
export const HUT_RESOURCE = "b32fa7f6-d464-403b-8a02-0292a64883bf";
export const LOCALS_RESOURCE = "38babeec-5c47-43d3-84e7-b13a4b89004f";

async function sql<T>(query: string, budget?: Budget): Promise<T[]> {
  await throttle();
  // transient 5xx / network errors are retried twice (the radius search holds subrequests back for this)
  const body = JSON.parse(await getText(`${SQL_API}?${new URLSearchParams({ sql: query })}`, 25000, budget, { retryTimeouts: false })) as { success?: boolean; result?: { records?: T[] } };
  if (!body.success) throw new Error("Open Data BCN query failed");
  return body.result?.records ?? [];
}

// ---------- Registre HUT ----------
export interface HutRecord {
  street: string; // "SANT JOSEP ORIOL"
  number: string; // "19"
  letter?: string;
  register?: string; // "HUTB-002222"
  places?: number;
  lat: number;
  lon: number;
}

const f6 = (n: number) => n.toFixed(6);

/** Pure: map a datastore row to a HutRecord. */
export function mapHut(r: Record<string, unknown>): HutRecord | undefined {
  const lat = Number(r.LATITUD_Y), lon = Number(r.LONGITUD_X);
  const street = typeof r.CARRER === "string" ? r.CARRER.trim() : "";
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || !street) return undefined;
  const places = Number(r.NUMERO_PLACES);
  return {
    street,
    number: String(r.NUM1 ?? "").trim(),
    letter: String(r.LLETRA1 ?? "").trim() || undefined,
    register: typeof r.NUMERO_REGISTRE_GENERALITAT === "string" ? r.NUMERO_REGISTRE_GENERALITAT : undefined,
    places: Number.isFinite(places) ? places : undefined,
    lat,
    lon,
  };
}

/** Registered tourist flats inside a bbox: 1 request (rounded bbox => good cache hit rate). undefined = unavailable. */
export async function fetchHutInBBox(b: BBox, budget?: Budget): Promise<HutRecord[] | undefined> {
  const r = (x: number, up: boolean) => (up ? Math.ceil(x * 1000) / 1000 : Math.floor(x * 1000) / 1000);
  const box = { south: r(b.south, false), north: r(b.north, true), west: r(b.west, false), east: r(b.east, true) };
  try {
    return await cached(`hut:${f6(box.south)},${f6(box.west)},${f6(box.north)},${f6(box.east)}`, async () => {
      const rows = await sql<Record<string, unknown>>(
        `SELECT "CARRER","NUM1","LLETRA1","NUMERO_REGISTRE_GENERALITAT","NUMERO_PLACES","LATITUD_Y","LONGITUD_X" FROM "${HUT_RESOURCE}" ` +
          `WHERE CAST("LATITUD_Y" AS float) BETWEEN ${f6(box.south)} AND ${f6(box.north)} AND CAST("LONGITUD_X" AS float) BETWEEN ${f6(box.west)} AND ${f6(box.east)} LIMIT 5000`,
        budget,
      );
      return rows.map(mapHut).filter((x): x is HutRecord => !!x);
    }, { budget });
  } catch (e) {
    if (e instanceof BudgetExceededError) throw e;
    return undefined;
  }
}

const normStreet = (s: string) =>
  deaccent(s).toUpperCase().replace(/\b(CARRER|CALLE|C\/|AVINGUDA|AVENIDA|PASSEIG|PASEO|PLACA|PLAZA|RAMBLA|RONDA|VIA|TRAVESSERA|DE|DEL|DELS|LA|LES|EL|ELS|L|D)\b/g, " ").replace(/[^A-Z0-9]+/g, " ").trim();

/** Tourist flats registered at the building whose address is e.g. "Carrer CONCA 21" (same street name + house number). Pure. */
export function hutAt(huts: HutRecord[], address: string | undefined): HutRecord[] {
  const m = /^(.*?)[\s,]+(\d+)\s*([A-Za-z])?\s*$/.exec(address?.trim() ?? "");
  if (!m) return [];
  const street = normStreet(m[1]);
  if (!street) return [];
  const letter = (m[3] ?? "").toUpperCase();
  return huts.filter((h) => h.number === String(Number(m[2])) && (h.letter ?? "").toUpperCase() === letter && (normStreet(h.street) === street || normStreet(h.street).includes(street) || street.includes(normStreet(h.street))));
}

export interface HutVerdict { count: number; share?: number; pts: number; why?: string }

/** Penalty for tourist-flat-heavy buildings (residential searches). `flats` = Cadastre residential flats, if known. Pure. */
export function hutPenalty(count: number, flats?: number): HutVerdict {
  if (count <= 0) return { count: 0, pts: 0 };
  const share = flats && flats > 0 ? Math.min(1, count / flats) : undefined;
  const sharePct = share !== undefined ? ` (${Math.round(share * 100)}% of ${flats} flats)` : "";
  if (count >= 5 || (share !== undefined && share >= 0.25)) return { count, share, pts: -12, why: `${count} registered tourist flats (HUT) in this building${sharePct} — HUT-heavy` };
  if (count >= 2 || (share !== undefined && share >= 0.1)) return { count, share, pts: -6, why: `${count} registered tourist flats (HUT) in this building${sharePct}` };
  return { count, share, pts: -2, why: `1 registered tourist flat (HUT) in this building${sharePct}` };
}

// ---------- ground-floor premises census ----------
export interface GroundFloorLocal {
  parcelRef: string;
  activity: string; // Nom_Activitat
  group?: string; // Nom_Grup_Activitat
  name?: string; // Nom_Local
}

export function mapLocal(r: Record<string, unknown>): GroundFloorLocal | undefined {
  const ref = typeof r.Referencia_Cadastral === "string" ? r.Referencia_Cadastral.trim().toUpperCase() : "";
  const activity = typeof r.Nom_Activitat === "string" ? r.Nom_Activitat.trim() : "";
  if (ref.length < 14 || !activity) return undefined;
  return {
    parcelRef: ref.slice(0, 14),
    activity,
    group: typeof r.Nom_Grup_Activitat === "string" ? r.Nom_Grup_Activitat.trim() || undefined : undefined,
    name: typeof r.Nom_Local === "string" ? r.Nom_Local.trim() || undefined : undefined,
  };
}

/** Ground-floor premises of up to 40 parcels in ONE request. undefined = unavailable. */
export async function fetchLocalsByParcels(parcelRefs: string[], budget?: Budget): Promise<GroundFloorLocal[] | undefined> {
  const refs = [...new Set(parcelRefs.map((r) => r.replace(/[^0-9A-Z]/gi, "").toUpperCase().slice(0, 14)).filter((r) => r.length === 14))].sort().slice(0, 40);
  if (!refs.length) return [];
  try {
    return await cached(`locals:${refs.join(",")}`, async () => {
      const rows = await sql<Record<string, unknown>>(
        `SELECT "Referencia_Cadastral","Nom_Activitat","Nom_Grup_Activitat","Nom_Local" FROM "${LOCALS_RESOURCE}" WHERE "Referencia_Cadastral" IN (${refs.map((r) => `'${r}'`).join(",")}) LIMIT 5000`,
        budget,
      );
      return rows.map(mapLocal).filter((x): x is GroundFloorLocal => !!x);
    }, { budget });
  } catch (e) {
    if (e instanceof BudgetExceededError) throw e;
    return undefined;
  }
}

/** Shop keyword -> pattern over the de-accented activity / group / name (Catalan + Spanish + English). */
const SHOPS: [RegExp, RegExp][] = [
  [/^(bakery|panader|forn|fleca|pastiss|pasteler)/, /forn de pa|fleca|panader|pastisser|pasteler|bakery|obrador|forn\b/],
  [/^(pharmac|farmaci|farmac)/, /farmaci|pharmac/],
  [/^(supermarket|supermerc|autoservei|colmado)/, /supermerc|autoservei|supermarket/],
  [/^(bar|cafe|cafeter|restaur|tapas)/, /\bbar\b|restaur|cafeter|\bcafe\b|tapes|bodega/],
  [/^(bank|banc|caixa)/, /\bbanc\b|\bbank\b|caixa d|oficina bancaria|entitat financera/],
  [/^(hairdress|perruquer|peluquer)/, /perruquer|peluquer|hairdress|estetica/],
  [/^(butcher|carnisser|carnicer)/, /carnisser|carnicer|butcher|xarcut/],
  [/^(greengrocer|fruiter|fruter|verdur)/, /fruiter|fruter|verdur/],
  [/^(book|llibrer|librer)/, /llibrer|librer|book/],
  [/^(florist|flor)/, /florist|flors/],
  [/^(dentist|clinic|doctor|metge)/, /dentist|clinic|odontol|metge/],
  [/^(laundry|tintorer|lavander)/, /tintorer|lavander|laundry/],
  [/^(optic|optica)/, /optic/],
];

/** Pattern matching a shop keyword like "bakery" / "farmàcia" / "forn"; unknown keywords match as a plain substring. */
export function shopPattern(keyword: string): RegExp {
  const k = deaccent(keyword).toLowerCase().trim();
  for (const [kw, pat] of SHOPS) if (kw.test(k)) return pat;
  return new RegExp(k.replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, "\\s+") || "$^");
}

export interface ShopVerdict { pts: number; why: string; matched?: GroundFloorLocal; sig: "match" | "other" | "none" }

/** Compare the claimed ground-floor shop with the census premises of one parcel. Pure. */
export function shopVerdict(keyword: string, locals: GroundFloorLocal[]): ShopVerdict {
  const pat = shopPattern(keyword);
  const text = (l: GroundFloorLocal) => deaccent(`${l.activity} ${l.group ?? ""} ${l.name ?? ""}`).toLowerCase();
  const hit = locals.find((l) => pat.test(text(l)));
  if (hit) return { pts: 12, sig: "match", matched: hit, why: `ground-floor ${hit.activity}${hit.name ? ` "${hit.name}"` : ""} in the Barcelona premises census matches "${keyword}"` };
  if (locals.length) return { pts: -3, sig: "other", why: `ground-floor census lists ${[...new Set(locals.map((l) => l.activity))].slice(0, 3).join(", ")} but no "${keyword}"` };
  return { pts: -5, sig: "none", why: `no ground-floor premises in the census for this parcel (claimed "${keyword}")` };
}

// ---------- ITE / elevator ----------
export interface IteStatus { registered: boolean; codes: string[]; note: string }

/** ITE (Inspecció Tècnica d'Edificis) status from the ICAEN certificates of a building. Not a registry lookup. */
export function iteStatus(certs: Pick<EnergyCert, "iteCertificate">[], yearBuilt?: number, now = new Date().getFullYear()): IteStatus {
  const codes = [...new Set(certs.map((c) => c.iteCertificate).filter((x): x is string => !!x))];
  const due = yearBuilt !== undefined && now - yearBuilt >= 45; // Catalonia: first ITE at 45 years
  return {
    registered: codes.length > 0,
    codes: codes.slice(0, 3),
    note: codes.length
      ? "an ITE certificate code appears in the ICAEN register for this building"
      : due
        ? "building is older than 45 years (ITE mandatory) but no ITE code appears in ICAEN — ask the seller for the ITE report"
        : "no ITE code in ICAEN (not required yet, or not entered)",
  };
}

export type ElevatorLikelihood = "likely" | "possible" | "unlikely" | "unknown";

/** Heuristic from the Cadastre: ≥5 residential floors => lift almost certain; ≤3 floors => rare. */
export function elevatorLikelihood(residentialFloors: string[] | undefined): ElevatorLikelihood {
  if (!residentialFloors?.length) return "unknown";
  const numeric = residentialFloors.filter((f) => /^\d+$/.test(f)).map(Number);
  const top = (numeric.length ? Math.max(...numeric) : 0) + (residentialFloors.includes("AT") ? 1 : 0) + (residentialFloors.includes("SA") ? 1 : 0);
  if (top >= 5) return "likely";
  if (top <= 3) return "unlikely";
  return "possible";
}

/** Points + reason for the claimed `has_elevator`. Pure. */
export function elevatorPoints(claimed: boolean | undefined, residentialFloors: string[] | undefined): { pts: number; why?: string } {
  if (claimed === undefined) return { pts: 0 };
  const l = elevatorLikelihood(residentialFloors);
  if (claimed && l === "likely") return { pts: 2, why: "Cadastre shows ≥5 residential floors — an elevator is likely" };
  if (claimed && l === "unlikely") return { pts: -6, why: "Cadastre shows ≤3 residential floors — an elevator is unlikely" };
  if (!claimed && residentialFloors && l === "likely" && residentialFloors.length >= 7) return { pts: -3, why: "Cadastre shows ≥7 residential floors — a building without elevator is unlikely" };
  return { pts: 0 };
}
