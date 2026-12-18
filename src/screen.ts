// Orchestration: address or cadastral ref -> combined building profile.
import { geocode, GeoResult } from "./geocode.js";
import { parcelFromCoords, coordsFromRef, buildingFromRef, CadastreBuilding, UnitSummary } from "./cadastre.js";
import { certsByParcel, certsNear, summarise, letterScore, EnergyCert } from "./icaen.js";
import { eraFor, EraProfile } from "./eras.js";
import { floorCode } from "./findListing.js";
import { noiseFor, heritageFor, asbestosFor } from "./layers.js";
import { mergeAddresses, cadastreAddressesOf } from "./addresses.js";
import { nearestStops, transitLoaded, TRANSIT_RADIUS_M, NearbyStop } from "./poi.js";

const REF_RE = /^[0-9A-Z]{14}([0-9A-Z]{6})?$/i;

export interface ScreenOptions {
  certificates?: number; // individual certs to include
  unitDetail?: boolean; // fetch every unit for the per-floor summary (slower)
  layers?: boolean; // noise / heritage / asbestos
  claimedAreaM2?: number; // from the listing (built area)
  claimedFloor?: string;
}

export interface Screening {
  input: string;
  location?: GeoResult;
  locationSource?: "geocoder" | "cadastre-ref"; // cadastre-ref: coordinates/address resolved from the cadastral reference
  cadastre?: CadastreBuilding;
  addresses?: string[]; // every known address of the building (corner buildings have two)
  cadastreAddress?: string; // the Cadastre's label for the parcel
  cadastreAddresses?: string[];
  icaenAddresses?: string[];
  yearBuilt?: number;
  yearSource?: "cadastre" | "energy-certificate";
  yearConflict?: string;
  era: EraProfile;
  energy: ReturnType<typeof summarise> & { matchedBy: "cadastral-ref" | "nearby-25m" | "none"; latest?: EnergyCert[] };
  listingCheck?: string[];
  noise?: unknown;
  heritage?: unknown;
  heritageSummary?: string;
  asbestos?: unknown;
  transit?: { available: boolean; radiusM?: number; stops?: NearbyStop[]; note: string };
  links: Record<string, string>;
  notPublic: string[];
  warnings: string[];
  riskScore: number; // 0 (best) .. ~10 (worst), for ranking only
}

/** One-line heritage status: individual catalogue protection is kept apart from blanket zone overlays. Pure. */
export function summariseHeritage(h: unknown): string | undefined {
  const r = h as { available?: boolean; protected?: boolean; level?: string; zoneOverlay?: boolean; zoneOverlays?: { name?: unknown }[] } | undefined;
  if (!r?.available) return undefined;
  if (r.protected) return `Individually catalogued heritage building${r.level ? ` (level ${r.level})` : ""}${r.zoneOverlay ? "; also inside a protection zone" : ""}.`;
  if (r.zoneOverlay) return `Not individually catalogued; inside blanket protection zone: ${(r.zoneOverlays ?? []).map((z) => String(z.name)).join("; ")}.`;
  return "No heritage protection found.";
}

/** Compare listing claims with the Cadastre per-floor summary. Pure. */
export function checkListing(s: UnitSummary | undefined, area?: number, floor?: string): string[] {
  if (!s || (!area && !floor)) return [];
  const out: string[] = [];
  const fc = floorCode(floor);
  const floorRow = fc ? s.floors.find((f) => floorCode(f.floor) === fc) : undefined;
  if (fc && s.floors.length && !floorRow)
    out.push(`Floor "${floor}" not found among residential floors in the Cadastre (${s.floors.map((f) => f.floor).join(", ")}). Listing may renumber floors.${s.sampled ? " (Only a sample of units was read, so the floor may simply be unsampled.)" : ""}`);
  const ref = floorRow ?? undefined;
  const maxM2 = ref?.m2Max ?? Math.max(...s.floors.map((f) => f.m2Max ?? 0));
  if (area && maxM2 > 0) {
    // Cadastre "sfc" is built area incl. share of common elements; listings rarely exceed it by >10%.
    if (area > maxM2 * 1.15)
      out.push(`Claimed ${area} m² exceeds the largest residential unit${ref ? ` on floor ${ref.floor}` : ""} in the Cadastre (${maxM2} m²) by ${Math.round((area / maxM2 - 1) * 100)}% — ask how it was measured (terrace? annexed unit? unregistered extension?).`);
    else out.push(`Claimed ${area} m² is consistent with the Cadastre (max ${maxM2} m²${ref ? ` on floor ${ref.floor}` : ""}).`);
  }
  if (s.truncated) out.push(s.note ?? `Only ${s.fetchedUnits}/${s.totalUnits} units were read — summary is partial.`);
  return out;
}

export async function screen(input: string, opts: ScreenOptions = {}): Promise<Screening> {
  const { certificates = 5, unitDetail = true, layers = true } = opts;
  const warnings: string[] = [];
  const clean = input.trim();
  let location: GeoResult | undefined;
  let parcelRef: string | undefined;
  let locationSource: Screening["locationSource"];

  if (REF_RE.test(clean.replace(/\s/g, ""))) {
    parcelRef = clean.replace(/\s/g, "").toUpperCase().slice(0, 14);
    // The Cadastre resolves a reference to its centroid + street address, so a ref gets the same coordinate-based layers
    // (noise, heritage, asbestos) as an address does.
    try {
      const c = await coordsFromRef(parcelRef);
      if (c.lat !== undefined && c.lon !== undefined) {
        location = { label: c.address ?? parcelRef, lat: c.lat, lon: c.lon };
        locationSource = "cadastre-ref";
      } else warnings.push(`Cadastre could not resolve coordinates for ${parcelRef}${c.errors.length ? ` (${c.errors.join("; ")})` : ""} — coordinate-based layers (heritage, asbestos) skipped.`);
    } catch (e) {
      warnings.push(`Cadastre coordinate lookup for ${parcelRef} failed: ${(e as Error).message} — coordinate-based layers (heritage, asbestos) skipped.`);
    }
  } else {
    try {
      location = (await geocode(clean)) ?? undefined;
      if (!location) warnings.push("ICGC geocoder found no address match (Catalonia only).");
    } catch (e) {
      warnings.push(`Geocoder failed: ${(e as Error).message}`);
    }
    if (location) locationSource = "geocoder";
    if (location) {
      try {
        const r = await parcelFromCoords(location.lat, location.lon);
        parcelRef = r.ref;
        if (!parcelRef) warnings.push(`Cadastre found no parcel at those coordinates ${r.errors.join("; ")}`.trim());
      } catch (e) {
        warnings.push(`Cadastre coordinate lookup failed: ${(e as Error).message}`);
      }
    }
  }

  let certs: EnergyCert[] = [];
  let matchedBy: Screening["energy"]["matchedBy"] = "none";
  try {
    if (parcelRef) {
      certs = await certsByParcel(parcelRef);
      if (certs.length) matchedBy = "cadastral-ref";
    }
    if (!certs.length && location) {
      certs = await certsNear(location.lat, location.lon);
      if (certs.length) {
        matchedBy = "nearby-25m";
        warnings.push("Energy certificates matched by distance (25 m), not by cadastral reference — may include neighbouring buildings.");
      }
    }
  } catch (e) {
    warnings.push(`ICAEN lookup failed: ${(e as Error).message}`);
  }

  // Cheap, capped-cost lookups run BEFORE the per-unit Cadastre fetches: Cloudflare allows only
  // 50 subrequests per invocation and the unit fetches are the only unbounded part.
  const lat = location?.lat;
  const lon = location?.lon;
  let noise, heritage, asbestos;
  let heritageSummary: string | undefined;
  if (layers) {
    if (lat && lon) asbestos = await asbestosFor(lat, lon);
    else asbestos = { available: false, note: "Coordinates could not be resolved for this input (see warnings), so the asbestos census section cannot be looked up." };
  }

  let cadastre: CadastreBuilding | undefined;
  if (parcelRef) {
    try {
      cadastre = await buildingFromRef(parcelRef, { detail: unitDetail, claimedFloor: opts.claimedFloor });
      if (cadastre.errors.length) warnings.push(...cadastre.errors.slice(0, 5).map((e) => `Cadastre: ${e}`));
    } catch (e) {
      warnings.push(`Cadastre lookup failed: ${(e as Error).message}`);
    }
  }

  // Cadastre year wins; ICAEN years are self-reported and sometimes a renovation year.
  let yearBuilt = cadastre?.yearBuilt;
  let yearSource: Screening["yearSource"] = yearBuilt ? "cadastre" : undefined;
  const certYears = certs.map((c) => c.yearBuilt).filter((v): v is number => !!v && v > 1000);
  let yearConflict: string | undefined;
  if (!yearBuilt && certYears.length) {
    yearBuilt = certYears.sort((a, b) => a - b)[Math.floor(certYears.length / 2)];
    yearSource = "energy-certificate";
  } else if (yearBuilt && certYears.some((y) => Math.abs(y - yearBuilt!) > 3)) {
    yearConflict = `Some energy certificates give other years (${[...new Set(certYears)].slice(0, 5).join(", ")}); using Cadastre ${yearBuilt}.`;
  }

  if (layers) {
    if (parcelRef) noise = noiseFor(parcelRef);
    heritage = lat && lon ? heritageFor(lat, lon) : { available: false, note: "Coordinates could not be resolved for this input (see warnings), so heritage cannot be looked up." };
    heritageSummary = summariseHeritage(heritage);
  }

  // Static metro / rail / tram data already in memory: no extra request.
  let transit: Screening["transit"];
  if (layers && location) {
    transit = transitLoaded()
      ? { available: true, radiusM: TRANSIT_RADIUS_M, stops: nearestStops(location.lat, location.lon), note: "Barcelona-area metro / FGC / rail / tram stops only (no buses; line numbers are not in the dataset). Distances are straight-line, walking times are estimates. Source: Open Data BCN (CC BY 4.0)." }
      : { available: false, note: "Transit data (transit.json.gz) is not loaded." };
  }

  // Data already fetched: the Cadastre label, its unit list and the certificates.
  const cadastreAddress = locationSource === "cadastre-ref" && location?.label !== parcelRef ? location?.label : undefined;
  const cadastreAddresses = cadastreAddressesOf(cadastre?.unitList);
  const icaenAddresses = matchedBy === "cadastral-ref" ? mergeAddresses(certs.map((c) => c.address)) : [];
  // The label carries the town after the number ("CL X 279 BARCELONA (BARCELONA)"): keep street + number.
  const label = cadastreAddress?.match(/^(.*?\s\d+[A-Z]?)\b/)?.[1];
  const addresses = mergeAddresses(cadastreAddresses, [label], icaenAddresses);

  const era = eraFor(yearBuilt);
  const summary = summarise(certs);
  const sevScore = { red: 6, amber: 3, green: 0 }[era.severity];
  const energyScore = letterScore(summary.medianLetter) ?? 3;
  const riskScore = Math.round((sevScore + energyScore * 0.66) * 10) / 10;

  return {
    input: clean,
    location,
    locationSource,
    cadastre,
    addresses,
    cadastreAddress,
    cadastreAddresses,
    icaenAddresses,
    yearBuilt,
    yearSource,
    yearConflict,
    era,
    energy: { ...summary, matchedBy, latest: certs.slice(0, certificates) },
    listingCheck: checkListing(cadastre?.summary, opts.claimedAreaM2, opts.claimedFloor),
    noise,
    heritage,
    heritageSummary,
    asbestos,
    transit,
    links: {
      ...(cadastre ? { facadePhoto: cadastre.facadePhoto, cadastre: cadastre.sede } : {}),
      icaenSearch: "https://icaen.gencat.cat/ca/energia/usos_energia/edificis/certificacio/",
      ...(lat && lon ? { map: `https://www.instamaps.cat/#18/${lat}/${lon}` } : {}),
      planning: "https://ajuntament.barcelona.cat/informaciourbanistica/cerca/ca/",
    },
    notPublic: [
      "ITE report + certificat d'aptitud — ask seller (legally required at sale for 45+ yr buildings)",
      "Aluminosis studies — ask the administrador de finques",
      "Community minutes (actes) and pending derrames — ask seller",
    ],
    warnings,
    riskScore,
  };
}
