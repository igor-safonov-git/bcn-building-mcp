// MCP tool definitions (shared by the Node/Express server and the Cloudflare Worker entry).
import { renderResult, type Verbosity } from "./compact.js";
import { normaliseListing } from "./groundTruth.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { screen } from "./screen.js";
import { certsByParcel, certsNear } from "./icaen.js";
import { geocode } from "./geocode.js";
import { findListing, DEFAULT_RADIUS_M, type ListingFacts, type CandidateBuilding, type PinKind } from "./findListing.js";
import { MAX_CIRCLE_RADIUS_M, MAX_PORTAL_CIRCLES } from "./portalCircles.js";
import { pinKindFor } from "./portalMetadata.js";
import { facadePhotos, photoContent, MAX_FACADE_PHOTOS } from "./facadePhoto.js";
import { sweepListing, passesAffordable, DEFAULT_MAX_PASSES, MAX_PASSES, type PassRunner, type PassResult } from "./identify.js";
import { explicitPoi } from "./poi.js";
import { matchCrossPortal, MAX_CANDIDATES, PortalListing } from "./crossPortal.js";
import { fetchHabitacliaListing, parseHabitacliaHtml, validateHabitacliaUrl, HABITACLIA_MAX_BYTES, type HabitacliaListing } from "./habitaclia.js";
import { viewProfile, parseViewCues, directionsFor, scoreView, solarSummary, staticImagery, mapillaryFacing, streetView, ICGC_ATTRIBUTION } from "./visualMatch.js";
import { coordsFromRef } from "./cadastre.js";
import { Budget, BudgetExceededError, SUBREQUEST_CAP } from "./http.js";

const score = (r: { riskScore?: number }) => r.riskScore ?? 99;

const listingShape = {
  portal: z.string().optional().describe("'idealista', 'fotocasa', 'habitaclia', 'pisos.com', 'yaencontre' or agency name of the site"),
  url: z.string().max(2000).optional(),
  title: z.string().max(500).optional(),
  description: z.string().max(4000).optional(),
  price_eur: z.number().positive().optional(),
  area_m2: z.number().positive().optional().describe("Built m²"),
  usable_m2: z.number().positive().optional(),
  rooms: z.number().int().min(0).max(30).optional().describe("Bedrooms"),
  bathrooms: z.number().int().min(0).max(20).optional(),
  floor: z.string().optional(),
  agency: z.string().max(200).optional(),
  street: z.string().max(200).optional(),
  number: z.string().max(10).optional(),
  address: z.string().max(300).optional(),
  postal_code: z.string().optional(),
  lat: z.number().min(-90).max(90).optional().describe("Latitude of this portal's map pin; with a radius_m it is this portal's location circle"),
  lon: z.number().min(-180).max(180).optional(),
  lng: z.number().min(-180).max(180).optional().describe("Alias of lon"),
  radius_m: z.number().positive().max(MAX_CIRCLE_RADIUS_M).optional().describe("Radius of this portal's approximate-location circle (m)"),
  year_built: z.number().int().optional(),
  energy_letter: z.string().length(1).optional(),
  energy_kwh_m2: z.number().optional(),
  co2_kg_m2: z.number().optional(),
  photo_hashes: z.array(z.string().regex(/^[0-9a-fA-F]{16}$/)).max(12).optional().describe("64-bit dHash of photos, 16 hex chars"),
  photo_urls: z.array(z.string().max(2000)).max(8).optional(),
  photo_base64: z.array(z.string().max(800_000)).max(3).optional().describe("Small JPEG/PNG photos, base64"),
};
const listingSchema = z.object(listingShape);

const toListing = (a: z.infer<typeof listingSchema>): PortalListing => {
  const { price_eur, area_m2, usable_m2, postal_code, photo_hashes, photo_urls, photo_base64, lng, radius_m, year_built, energy_letter, energy_kwh_m2, co2_kg_m2, ...rest } = a;
  const l: PortalListing = {
    ...rest, lon: rest.lon ?? lng, radiusM: radius_m, yearBuilt: year_built, energyLetter: energy_letter, energyKwhM2: energy_kwh_m2, co2KgM2: co2_kg_m2,
    priceEur: price_eur, areaM2: area_m2, usableM2: usable_m2, postalCode: postal_code, photoHashes: photo_hashes, photoUrls: photo_urls, photoBase64: photo_base64,
  };
  return Object.fromEntries(Object.entries(l).filter(([, v]) => v !== undefined)) as PortalListing;
};

const json = (r: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(r, null, 2) }] });
const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });

const circleSchema = z.object({
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180).optional(),
  lng: z.number().min(-180).max(180).optional().describe("Alias of lon"),
  radius_m: z.number().positive().max(MAX_CIRCLE_RADIUS_M).optional().describe(`Radius of the portal's circle in metres (default ${DEFAULT_RADIUS_M}, max ${MAX_CIRCLE_RADIUS_M})`),
  portal: z.string().max(100).optional().describe("'idealista', 'fotocasa', 'habitaclia', 'pisos.com'…"),
}).refine((c) => c.lon !== undefined || c.lng !== undefined, { message: "give lon (or lng)", path: ["lon"] });

/** Inputs shared by find_listing_building and identify_listing. */
const findShape = {
  cert_number: z.string().min(3).optional().describe("ICAEN energy-certificate registration number (num_cas, e.g. '8PSRVP8T1'): exact, case/whitespace-insensitive lookup. Overrides all other location inputs"),
  street: z.string().min(2).optional().describe("Street name, e.g. 'Carrer de Pallars'. Required unless lat+lon, cert_number or energy_kwh_m2/co2_kg_m2 are given"),
  municipality: z.string().optional().describe("Default 'Barcelona' for street-only lookups; with a pin it is only a filter if you pass it"),
  lat: z.number().min(-90).max(90).optional().describe("Latitude of the portal's approximate map pin (give together with lon)"),
  lon: z.number().min(-180).max(180).optional().describe("Longitude of the portal's approximate map pin"),
  radius_m: z.number().min(10).max(300).optional().describe("Search radius around the pin in metres (default 150, max 300)"),
  portal_circles: z.array(circleSchema).max(MAX_PORTAL_CIRCLES).optional().describe("The location circles several portals draw for the same flat ({lat, lon or lng, radius_m, portal}). The flat lies in every one of them: overlapping circles are intersected (the smallest one is fetched, parcels and certificates must lie in all), a circle that overlaps no others is dropped as an outlier, and when none overlap the smallest circle is used. With them lat/lon may be left out; a given pin counts as one more circle, and so do the circles of confident cross_portal_listings that carry lat + lon/lng + radius_m. Reported as circleTightening"),
  postal_code: z.string().optional().describe("5-digit postcode(s), comma-separated — strongly recommended for long streets"),
  area_m2: z.number().positive().optional().describe("Area shown in the listing; read as built (construida) unless area_type is 'useful'. Compared with the Cadastre's built m²"),
  usable_m2: z.number().positive().optional().describe("Useful area (superficie útil) when the listing shows both: compared directly (±5%/±10%) with ICAEN certificate areas, which are usable m². Pass it alongside area_m2 (built) whenever known — with only a built area, ICAEN matching falls back to a looser built→usable band"),
  area_type: z.enum(["built", "useful"]).default("built").describe("How to read area_m2. Listings usually show built (construida)"),
  floor: z.string().optional().describe("e.g. '3', 'bajo', 'principal', 'ático'"),
  year_built: z.number().int().optional(),
  energy_letter: z.string().length(1).optional(),
  energy_kwh_m2: z.number().optional(),
  co2_kg_m2: z.number().optional(),
  exclude_refs: z.array(z.string()).max(1000).optional().describe("Radius searches only: cadastral parcel refs (14 or 20 characters) to skip, normally pagination.nextExcludeRefs from the previous call with the same inputs, so the next batch of unexamined parcels is inspected. Parcels examined by earlier calls are re-scored from the cache, so each call returns the ranking merged over all pages (pagination.rankingScope says so; if it reads this-page-only, keep the earlier results). Repeat while pagination.hasMore is true (stop if a call examines nothing)"),
  number_from: z.number().int().optional().describe("Lowest house number to consider (street and radius lookups)"),
  number_to: z.number().int().optional().describe("Highest house number to consider (street and radius lookups)"),
  exclude_numbers: z.array(z.union([z.string(), z.number()])).max(100).optional().describe("House numbers already ruled out, e.g. ['12', '14B']"),
  heating_fuel: z.string().optional().describe("Heating/energy system in the listing: 'gas', 'electric', 'gasoil', 'biomass', 'solar', 'geothermal' (also es/ca words such as 'gas natural', 'calefacció elèctrica')"),
  has_elevator: z.boolean().optional().describe("Listing says the building has (true) / lacks (false) an elevator"),
  has_terrace: z.boolean().optional().describe("Listing mentions a terrace (recorded; no open dataset lists terraces, so it does not change the ranking)"),
  is_duplex: z.boolean().optional().describe("Listing is a duplex: a ±1 floor difference to the certificate is accepted"),
  ground_floor_shop: z.string().optional().describe("Business on the building's ground floor, e.g. 'bakery', 'pharmacy', 'forn', 'farmàcia' (Barcelona premises census)"),
  description: z.string().max(4000).optional().describe("Listing text. Parsed for walking-time / proximity clues ('2 min from Verdaguer', 'near Sagrada Família'), 'above a pharmacy', elevator / terrace / duplex / floor words"),
  poi_constraints: z.array(z.object({
    name: z.string().min(2).describe("Metro/rail station or landmark, e.g. 'Verdaguer'"),
    max_minutes: z.number().positive().max(30).optional().describe("Walking minutes claimed (≈64 m straight-line per minute)"),
    max_distance_m: z.number().positive().max(3000).optional().describe("Straight-line distance limit in metres (default 400)"),
  })).max(5).optional().describe("Explicit proximity constraints (same as parsing them from description)"),
  avoid_tourist_flats: z.boolean().optional().describe("Down-rank buildings with registered tourist flats (HUT). Default false: they are only reported"),
  price_eur: z.number().positive().optional().describe("Asking price (used to match cross_portal_listings)"),
  rooms: z.number().int().min(0).max(30).optional().describe("Bedrooms"),
  bathrooms: z.number().int().min(0).max(20).optional(),
  agency_name: z.string().max(200).optional(),
  photo_hashes: z.array(z.string().regex(/^[0-9a-fA-F]{16}$/)).max(12).optional().describe("dHash of the listing's photos"),
  cross_portal_listings: z.array(listingSchema).max(MAX_CANDIDATES).optional().describe("Candidate duplicates of this listing from other portals / agencies"),
  fetch_listing_pages: z.boolean().optional().describe("Read public metadata of URL-only cross_portal_listings (default false)"),
  fetch_metadata: z.boolean().optional().describe("Alias of fetch_listing_pages (the name match_cross_portal_listings uses); either one set to true enables it"),
  orientation: z.string().optional().describe("Claimed orientation, e.g. 'south', 'SE', 'sur-este'"),
  community_fee_eur: z.number().min(0).max(2000).optional().describe("Monthly community fees (gastos de comunidad) in EUR"),
  portal_metadata: z.object({
    portal: z.string().optional(),
    listingUrl: z.string().max(2000).optional(),
    showAddress: z.boolean().optional().describe("false = the portal hides the address, so the pin is approximate"),
    neighborhood: z.string().max(100).optional(),
    jsonLd: z.unknown().optional().describe("The page's JSON-LD (object, array or string)"),
    rawMeta: z.record(z.string(), z.unknown()).optional(),
    communityFeeEur: z.number().min(0).max(2000).optional(),
  }).optional(),
  neighbourhood: z.string().optional().describe("Barcelona barri the portal states for the listing (e.g. 'el Putxet i el Farró'), with lat/lon: buildings clearly outside it rank lower. Names that are not one of the 73 official barris are ignored"),
  new_build: z.boolean().optional().describe("New-build or fully rehabilitated building (obra nueva / rehabilitación integral; also read from description). The Cadastre usually still shows the old state of such a site, so the year pre-filter is switched off and empty plots, other-use parcels and undivided buildings inside the circle are returned under `anomalies`"),
  operation: z.enum(["sale", "rent"]).optional().describe("What the listing offers. A certificate issued for the same purpose is weak support"),
  listed_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Date the listing was published (yyyy-mm-dd). A certificate registered within the year before it is weak support. Default: today"),
  pin_kind: z.enum(["exact", "jittered"]).optional().describe("How the portal placed the map pin, when you know it. 'exact' = at the address itself (Idealista when it shows the address; Habitaclia new developments, whose pins have 6-7 decimals): the building at the pin then ranks first. 'jittered' = moved by a random 20-100 m (Habitaclia second-hand listings, whose pins have 11+ decimals). Leave it out when unsure. Without it, it is read from portal_metadata (portal + showAddress) where that is safe. Always pass lat/lon unrounded"),
  widen_snapped_pin: z.boolean().optional().describe("Widen the default radius when the pin looks snapped / rounded (default true; an explicit radius_m is never changed)"),
};
const findObject = z.object(findShape);
type FindArgs = z.infer<typeof findObject>;

/** Tool arguments -> ListingFacts. Pure. */
/**
 * The pin kind the page data implies, for a caller that did not state one. A short Habitaclia coordinate is not taken as exact
 * here: the caller may have rounded a moved pin, and a wrong "exact" outweighs every other clue. Pure.
 */
export function pinKindFromMetadata(m: { portal?: string; showAddress?: boolean } | undefined, lat?: number, lon?: number): PinKind | undefined {
  if (!m?.portal || lat === undefined || lon === undefined) return undefined;
  const kind = pinKindFor(m.portal, lat, lon, m.showAddress);
  return kind === "exact" && /habitaclia/i.test(m.portal) ? undefined : kind;
}

export function toFacts(a: FindArgs): ListingFacts {
  return {
      certNumber: a.cert_number?.trim() || undefined,
      street: a.street?.trim() || undefined,
      municipality: a.municipality,
      lat: a.lat,
      lon: a.lon,
      radiusM: a.lat !== undefined || a.lon !== undefined ? a.radius_m : undefined, // unset = 150 m, widened for a snapped pin
      portalCircles: a.portal_circles?.map((c) => ({ lat: c.lat, lon: c.lon ?? c.lng, radiusM: c.radius_m, portal: c.portal })),
      postalCode: a.postal_code,
      areaM2: a.area_m2,
      usableM2: a.usable_m2,
      areaType: a.area_type,
      floor: a.floor,
      yearBuilt: a.year_built,
      energyLetter: a.energy_letter,
      energyKwhM2: a.energy_kwh_m2,
      co2KgM2: a.co2_kg_m2,
      numberFrom: a.number_from,
      numberTo: a.number_to,
      excludeNumbers: a.exclude_numbers?.map(String),
      excludeRefs: a.exclude_refs,
      heatingFuel: a.heating_fuel,
      hasElevator: a.has_elevator,
      hasTerrace: a.has_terrace,
      isDuplex: a.is_duplex,
      groundFloorShop: a.ground_floor_shop?.trim() || undefined,
      description: a.description,
      poiConstraints: a.poi_constraints?.map((p) => explicitPoi(p.name, p.max_minutes, p.max_distance_m)),
      avoidTouristFlats: a.avoid_tourist_flats,
      priceEur: a.price_eur,
      rooms: a.rooms,
      bathrooms: a.bathrooms,
      agencyName: a.agency_name,
      photoHashes: a.photo_hashes,
      crossPortalListings: a.cross_portal_listings?.map(toListing),
      fetchListingPages: a.fetch_listing_pages || a.fetch_metadata,
      orientation: a.orientation,
      communityFeeEur: a.community_fee_eur,
      portalMetadata: a.portal_metadata,
      pinKind: a.pin_kind ?? pinKindFromMetadata(a.portal_metadata, a.lat, a.lon),
      widenSnappedPin: a.widen_snapped_pin ?? true,
      neighbourhood: a.neighbourhood,
      newBuild: a.new_build,
      listedDate: a.listed_date,
      operation: a.operation,
  };
}

const facadeParam = z.number().int().min(0).max(MAX_FACADE_PHOTOS).default(0).describe(`Attach the Cadastre façade photo of the first N candidates (max ${MAX_FACADE_PHOTOS}) to the answer as images, so you can compare them with the listing's exterior / balcony / entrance photos right away. One request each`);

/** The tool answer: the result as text, then (optionally) the façade photos of the leading candidates as image blocks. */
async function answer<R extends { candidates: CandidateBuilding[]; warnings: string[] }>(r: R, verbosity: Verbosity | undefined, photos: number | undefined, budget: Budget | undefined) {
  const shots = photos ? await facadePhotos(r.candidates, photos, budget, r.warnings) : [];
  const withNote = shots.length ? { ...r, facadePhotosAttached: shots.map((p) => ({ candidate: p.rank, parcelRef: p.parcelRef, address: p.address })) } : r;
  return { content: [{ type: "text" as const, text: renderResult(withNote, verbosity) }, ...photoContent(shots)] };
}

/** `preSpentSubrequests`: fetches the host already made in this invocation (Worker static assets), taken off every budget. */
export interface ServerOptions {
  preSpentSubrequests?: number;
  /**
   * identify_listing: run one pass somewhere with its own subrequest budget (the Worker passes a service binding to itself).
   * Absent = passes run in this process, each with a fresh Budget.
   */
  remotePass?: PassRunner;
  /** Subrequests this invocation may make in total (Cloudflare: 50 on the free plan). Limits in-process passes. Absent = no limit (Node). */
  platformSubrequestLimit?: number;
  /**
   * Load the data files a tool is about to use (the Worker loads them lazily from its static assets). Returns the asset
   * requests made, which come off that tool's budget. Absent = the host loaded everything already (Node).
   */
  ensureAssets?: (need: AssetNeed) => Promise<number>;
}

/** What one call needs from the prepared data files. */
export interface AssetNeed { barris?: boolean; transit?: boolean; layers?: boolean; parcels?: boolean }

/** Does a cross-portal listing carry a location circle (position + radius)? */
const hasCircle = (l: PortalListing) => l.lat !== undefined && (l.lon ?? l.lng) !== undefined && l.radiusM !== undefined;

/** Which data files a listing search reads (noise / heritage are only used by screen_building). Pure. */
export const findAssetNeed = (f: ListingFacts): AssetNeed => {
  // Radius mode (a pin or portal circles, no certificate number) reads the static building index, and needs the barri outlines to know the
  // circle is inside the city.
  const radius = ((f.lat !== undefined && f.lon !== undefined) || !!f.portalCircles?.length || !!f.crossPortalListings?.some(hasCircle)) && !f.certNumber?.trim();
  return {
    barris: !!(radius || f.neighbourhood || f.portalMetadata),
    transit: !!(f.description?.trim() || f.poiConstraints?.length),
    parcels: radius,
  };
};

export function buildServer(opts: ServerOptions = {}) {
  const newBudget = (spent = opts.preSpentSubrequests ?? 0) => new Budget(SUBREQUEST_CAP, spent);
  /** Load what a listing search reads; returns the subrequests this invocation has made before the search starts. */
  const spentAfterAssets = async (f: ListingFacts, need = findAssetNeed(f)) =>
    (opts.preSpentSubrequests ?? 0) + ((await opts.ensureAssets?.(need)) ?? 0);
  const server = new McpServer({ name: "bcn-building", version: "0.2.0" });

  server.registerTool(
    "screen_building",
    {
      title: "Screen a building",
      description:
        "Screen one Catalan building (Barcelona and the rest of Catalonia) for buyer risk. Input: a street address " +
        "(e.g. 'Carrer de Pallars 120, Barcelona') or a 14/20-char Spanish cadastral reference. Returns: Cadastre build year " +
        "and unit count, build-era risk profile (aluminosis era, insulation, asbestos, acoustics, ITE obligation), " +
        "ICAEN energy-certificate summary for the building (A–G distribution, ITE codes, facade/window U-values), " +
        "all known addresses of the building (Cadastre and certificate labels may name different streets), " +
        "residential unit summary from the Cadastre (floors, flats per floor, m² per floor, garages/shops), a check of " +
        "the listing's claimed m² and floor against it, Barcelona façade noise (day/night dB), heritage-protection status, " +
        "the nearest metro / rail / tram stops within 800 m, fibre-cement (asbestos) roof count for the census section, the direct Cadastre façade photo URL, and the " +
        "documents that are NOT public and must be requested from the seller. Heuristics, not a survey.",
      inputSchema: {
        address_or_ref: z.string().min(3).describe("Street address in Catalonia, or cadastral reference (a cadastral reference is resolved to coordinates too, so all layers work either way)"),
        certificates: z.number().int().min(0).max(30).optional().describe("How many individual certificates to include (default 5)"),
        claimed_area_m2: z.number().positive().optional().describe("m² stated in the listing, to sanity-check"),
        claimed_floor: z.string().optional().describe("Floor stated in the listing"),
        unit_detail: z.boolean().optional().describe("Read units for the per-floor summary (default true; ~0.2 s per unit). Capped at ~32 units (claimed floor first, then a sample of every floor) to respect Cloudflare's 50-subrequest limit; the response says when units were sampled"),
        layers: z.boolean().optional().describe("Noise, heritage, asbestos, nearby transit (default true)"),
      },
    },
    async ({ address_or_ref, certificates, claimed_area_m2, claimed_floor, unit_detail, layers }) => {
      if (layers !== false) await opts.ensureAssets?.({ transit: true, layers: true });
      const r = await screen(address_or_ref, {
        certificates: certificates ?? 5,
        claimedAreaM2: claimed_area_m2,
        claimedFloor: claimed_floor,
        unitDetail: unit_detail ?? true,
        layers: layers ?? true,
      });
      return { content: [{ type: "text", text: JSON.stringify(r, null, 2) }] };
    },
  );

  server.registerTool(
    "compare_buildings",
    {
      title: "Compare several buildings",
      description:
        "Screen up to 15 addresses or cadastral references and return a table ranked from lowest to highest risk score " +
        "(build-era severity + median energy letter). The score is only for sorting a shortlist — read each row's risks.",
      inputSchema: {
        items: z.array(z.string().min(3)).min(2).max(15).describe("Addresses or cadastral references"),
      },
    },
    async ({ items }) => {
      const results = [];
      for (const it of items) {
        // sequential on purpose: be gentle with public government services
        try {
          results.push(await screen(it, { certificates: 0, unitDetail: false, layers: false }));
        } catch (e) {
          results.push({ input: it, error: (e as Error).message });
        }
      }
      const rows = results
        .map((r) =>
          "error" in r
            ? { input: r.input, error: r.error }
            : {
                input: r.input,
                address: r.location?.label,
                parcelRef: r.cadastre?.parcelRef,
                facadePhoto: r.cadastre?.facadePhoto,
                yearBuilt: r.yearBuilt,
                era: r.era.era,
                severity: r.era.severity,
                units: r.cadastre?.units,
                energyMedian: r.energy.medianLetter,
                energyCerts: r.energy.count,
                topRisks: r.era.risks.slice(0, 2),
                riskScore: r.riskScore,
                warnings: r.warnings,
              },
        )
        .sort((a, b) => score(a) - score(b));
      return { content: [{ type: "text", text: JSON.stringify(rows, null, 2) }] };
    },
  );

  server.registerTool(
    "energy_certificates",
    {
      title: "List energy certificates",
      description:
        "Raw ICAEN energy-certificate records for a building (by cadastral reference) or around an address (25–200 m). " +
        "Useful to see individual flats' ratings, years, U-values and annual energy cost.",
      inputSchema: {
        address_or_ref: z.string().min(3),
        radius_m: z.number().min(10).max(200).optional().describe("Only for address search; default 25"),
        limit: z.number().int().min(1).max(200).optional(),
      },
    },
    async ({ address_or_ref, radius_m, limit }) => {
      const s = address_or_ref.replace(/\s/g, "");
      let certs;
      // Same rule as screen.ts: only a full 14/20-char ref counts (the old prefix test matched addresses like "Carrer de Pallars...").
      if (/^[0-9A-Z]{14}([0-9A-Z]{6})?$/i.test(s)) certs = await certsByParcel(s, limit ?? 50);
      else {
        const g = await geocode(address_or_ref);
        if (!g) return { content: [{ type: "text", text: "Address not found by the ICGC geocoder." }], isError: true };
        certs = await certsNear(g.lat, g.lon, radius_m ?? 25, limit ?? 50);
      }
      return { content: [{ type: "text", text: JSON.stringify(certs, null, 2) }] };
    },
  );

  server.registerTool(
    "extract_habitaclia_listing",
    {
      title: "Read a Habitaclia listing page",
      description:
        "Extract the facts Habitaclia embeds in a listing page (window.__INITIAL_PROPS__ JSON), which are richer than the page's JSON-LD: street AND house number " +
        "(address.visibility says how exact: ZONE / STREET / EXACT), postal code, neighbourhood / district, the map pin (coordinates.pin_kind: 'jittered' = moved, " +
        "'exact' = a short coordinate; only EXACT-visibility listings are passed on as exact pins), price, built m², rooms, bathrooms, floor (normalised: '2', 'bajo', 'entresuelo'), " +
        "build year, the energy certificate (rating, kWh/m², CO₂ kg/m² — absent when the certificate is PENDING), elevator / terrace / duplex / penthouse, orientation, heating, agency and photos. " +
        "Give `url` (a https://…habitaclia.com listing URL; fetched with plain browser headers after checking robots.txt — 401/403/429 and bot checks are reported, never retried or bypassed) " +
        "or `html` (the page source, if you already have it; `url` is then only recorded). `identify_listing_input` is ready to pass to identify_listing / find_listing_building " +
        "(only populated fields; an EXACT listing also pins number_from/number_to to its house number — drop them if you doubt the number). Search-results pages are not listings and return ok:false.",
      inputSchema: {
        url: z.string().max(2000).optional().describe("Habitaclia listing URL (https only, habitaclia.com or *.habitaclia.com)"),
        html: z.string().max(HABITACLIA_MAX_BYTES).optional().describe("Raw HTML of the listing page, when you already fetched it"),
      },
    },
    async ({ url, html }) => {
      const u = url?.trim() || undefined;
      const h = html?.trim() ? html : undefined;
      if (!u && !h) return fail("extract_habitaclia_listing: give `url` (a Habitaclia listing URL) or `html` (the page source).");
      const shape = (l: HabitacliaListing, finalUrl?: string, extra: Record<string, unknown> = {}) => ({
        ok: l.ok,
        ...(l.reason ? { reason: l.reason } : {}),
        url: l.url ?? finalUrl ?? u,
        listing: { portal: l.portal, id: l.id, reference: l.reference, legacy_numeric_id: l.legacyNumericId, kind: l.kind },
        address: {
          street: l.address.street, number: l.address.number, full_address: l.address.fullAddress, visibility: l.address.visibility,
          display_address_line: l.address.displayAddressLine, display_zone_line: l.address.displayZoneLine, postal_code: l.address.postalCode,
          neighborhood: l.address.neighborhood, district: l.address.district, municipality: l.address.municipality, province: l.address.province,
        },
        coordinates: l.coordinates ? { lat: l.coordinates.lat, lon: l.coordinates.lon, decimals: l.coordinates.decimals, pin_kind: l.coordinates.pinKind } : null,
        clues: l.clues,
        identify_listing_input: l.identifyListingInput,
        warnings: l.warnings,
        ...extra,
      });
      try {
        if (h) {
          const bad = u ? validateHabitacliaUrl(u) : undefined;
          const parsed = parseHabitacliaHtml(h, u);
          return json(shape(bad && !bad.ok ? { ...parsed, warnings: [`url ignored: ${bad.reason}`, ...parsed.warnings] } : parsed));
        }
        const budget = newBudget();
        const r = await fetchHabitacliaListing(u!, { budget });
        if (r.listing) return json(shape(r.listing, r.finalUrl, { ...(r.ok ? {} : { ok: false, reason: r.detail ?? r.reason }), subrequestsUsed: budget.used }));
        return json({ ok: false, url: u, reason: r.detail ?? r.reason, failure: r.reason, ...(r.status ? { status: r.status } : {}), warnings: [r.detail ?? String(r.reason)], subrequestsUsed: budget.used });
      } catch (e) {
        return fail(`extract_habitaclia_listing failed: ${(e as Error).message}`);
      }
    },
  );

  server.registerTool(
    "match_cross_portal_listings",
    {
      title: "Find the same flat on other portals",
      description:
        "Compare one property listing against candidate listings from Idealista, Fotocasa, Habitaclia, Pisos.com, Yaencontre and agency " +
        "sites (gather them yourself, e.g. with a browser). Matches on price (±5%), m², rooms, bathrooms, floor, agency name and photo " +
        "fingerprints, and reports any street / house number a confident duplicate reveals (leakedAddress, addressClues). " +
        "With fetch_listing_pages (alias: fetch_metadata), public JSON-LD / OpenGraph data of URL-only listings is read when robots.txt allows; 401/403/429 and bot " +
        "checks are reported, never bypassed.",
      inputSchema: {
        target: listingSchema,
        candidates: z.array(listingSchema).min(1).max(MAX_CANDIDATES),
        fetch_metadata: z.boolean().optional().describe("Read public pages / photos for listings given only as URLs (default false)"),
        fetch_listing_pages: z.boolean().optional().describe("Alias of fetch_metadata (the name find_listing_building uses); either one set to true enables it"),
      },
    },
    async ({ target, candidates, fetch_metadata, fetch_listing_pages }) => {
      const fetchPages = fetch_metadata || fetch_listing_pages;
      try {
        const budget = newBudget();
        const r = await matchCrossPortal(toListing(target), candidates.map(toListing), { budget, fetchMetadata: fetchPages, fetchPhotos: fetchPages });
        return json({ ...r, subrequestsUsed: budget.used });
      } catch (e) {
        return fail(`match_cross_portal_listings failed: ${(e as Error).message}`);
      }
    },
  );

  server.registerTool(
    "visual_building_cues",
    {
      title: "Façade imagery, view and sun cues for a building",
      description:
        "For one building (cadastral reference, or lat + lon): façade photo / Street View / Mapillary links, and from ICGC 1 m LiDAR " +
        "heights how far and how high the neighbours are in each direction at a given floor, with direct-sun hours in winter, equinox and " +
        "summer. Use it to check claims such as 'sol de tarde', 'vistas despejadas' or 'orientación sur'. Heuristic.",
      inputSchema: {
        parcel_ref: z.string().min(14).max(20).optional(),
        lat: z.number().min(40).max(43).optional(),
        lon: z.number().min(0).max(4).optional(),
        floor: z.string().optional(),
        orientation: z.string().optional().describe("e.g. 'south', 'SE', 'este'"),
        description: z.string().max(4000).optional().describe("Listing text to read light / view claims from"),
      },
    },
    async (a) => {
      try {
        const budget = newBudget();
        const warnings: string[] = [];
        let { lat, lon } = a;
        if ((lat === undefined || lon === undefined) && a.parcel_ref) ({ lat, lon } = await coordsFromRef(a.parcel_ref, budget));
        if (lat === undefined || lon === undefined) return fail("Provide lat + lon, or a parcel_ref that the Cadastre can locate.");
        const cues = parseViewCues(a.description, a.orientation);
        let view;
        try {
          view = await viewProfile(lat, lon, a.floor, directionsFor(cues), budget);
        } catch (e) {
          if (!(e instanceof BudgetExceededError)) warnings.push("ICGC elevation service unavailable — solar figures ignore neighbouring buildings.");
        }
        const imagery = staticImagery(lat, lon, a.parcel_ref);
        imagery.mapillary = await mapillaryFacing(lat, lon, budget);
        imagery.streetView = await streetView(lat, lon, budget);
        return json({
          location: { lat, lon }, floor: a.floor, cues, imagery, view, verdict: view ? scoreView(cues, view) : undefined,
          solar: solarSummary(cues, view), warnings, subrequestsUsed: budget.used, ...(view ? { attribution: ICGC_ATTRIBUTION } : {}),
        });
      } catch (e) {
        return fail(`visual_building_cues failed: ${(e as Error).message}`);
      }
    },
  );

  server.registerTool(
    "find_listing_building",
    {
      title: "Find which building a listing is in",
      description:
        "Find the real building behind a property listing that hides the house number. Give a street, and/or the portal's " +
        "approximate map pin (lat + lon, with radius_m default 150, max 300). Street only: ranks the buildings on the street by how " +
        "well their ICAEN energy certificates match the listing (area — built and/or usable, floor, build year, energy letter, kWh/m², CO₂). " +
        "With a pin: scores every ICAEN certificate inside the radius AND every Cadastre parcel inside it (so buildings whose flat " +
        "has no certificate are covered too): Cadastre build year, whether the claimed floor exists, and whether flats on that floor " +
        "(garages/storage/basements excluded) have the claimed m². Street + pin filters by both. Duplicates are merged by 14-char " +
        "parcel ref. Each candidate has address/number, parcelRef, distanceM from the pin, score, reasons, facadePhoto, cadastreLink and " +
        "confidence: 'high' = one certificate matches BOTH kWh/m² and CO₂ exactly, or only one building in the scope matches the pair (±2%), or exact kWh/m² + area + floor when CO₂ is not given; " +
        "'medium' = a ±2% near-match shared by several buildings, one energy figure plus another fact, or (no certificate) Cadastre year ±3 + floor exists + flat size fits; 'low' = weaker. " +
        "exclude_numbers drops house numbers you already ruled out; number_from/number_to restrict the range. " +
        "Uses ≤45 outbound requests per call (Cloudflare cap is 50); subrequestsUsed is reported and the output says when the budget " +
        "limited coverage. When pagination.hasMore is true, call again with exclude_refs = pagination.nextExcludeRefs to sweep the remaining parcels. Places named in description narrow which parcels are inspected (searchNarrowing). Placeholder energy figures (999/99, 500/75, 0/0…) and figures no certificate in town has are ignored (ignoredEnergy). kWh/m² and CO₂ from the listing's energy label are near-unique — pass them when shown. Confirm visually with facadePhoto. " +
        "Also works WITHOUT street or pin: (a) cert_number = the ICAEN registration number (num_cas) — direct lookup, confidence 'high', with Cadastre " +
        "unit/year verification; (b) energy_kwh_m2 and/or co2_kg_m2 alone (±2% / ±0.05 min) searches the whole municipality (default Barcelona) " +
        "and optional postal_code(s), groups certificates by building and verifies the top candidates against the Cadastre. When kWh and CO₂ are both " +
        "given, a pair matching only ONE building in the scope is a unique fingerprint (score boost; confidence 'high' only if both match exactly, unless the Cadastre shows the claimed floor " +
        "does not exist); 2–3 buildings get a rarity note in reasons. " +
        "Optional richer clues: heating_fuel (compared with the ICAEN heating emission factor / biomass / geothermal / solar flags), has_elevator " +
        "(vs Cadastre floor count), is_duplex (accepts ±1 floor), has_terrace (recorded only), ground_floor_shop ('bakery', 'farmàcia'… checked in the Barcelona " +
        "ground-floor premises census), description (listing text: '2 min from Verdaguer', 'near Sagrada Família', 'above a pharmacy', 'sin ascensor' are " +
        "parsed into distance / shop / elevator clues) and poi_constraints (explicit walking-time constraints, resolved on Barcelona's metro/rail exits). " +
        "Floors accept es/ca words (bajo/baixos, entresuelo/entresòl, principal, ático/àtic, sobreático, 1r, 2n…). Buildings with several registered tourist flats " +
        "(Registre HUT) are reported as touristFlats (information only); they are down-ranked only with avoid_tourist_flats=true. Each candidate also carries evidence (likelihood ratios), logOdds, relativeShare and probability " +
        "(both a softmax over the ranking score among the returned candidates, so it never increases down the list — NOT an absolute certainty; see scoringNote). A shared top score is reported as `tie`. Radius searches only return buildings whose distanceM is within radiusM and report coverage {totalInRadius (null when the Cadastre map failed), filtered, examined, unexamined, partial, failed}. A floor stated in the description that contradicts `floor` is reported in floorClues and both are treated as possible. Candidates list addresses / cadastreAddresses / icaenAddresses (corner buildings have two streets). Extra signals: cross_portal_listings (duplicates on other portals; a revealed address is scored), " +
        "places named in description (metro/FGC/tram/bus, markets, parks, hospitals, schools… → spatialMap of walking distances), orientation / light / " +
        "view claims (checked against ICGC LiDAR heights), community_fee_eur (elevator / services hint), portal_metadata, and pinQuality: a snapped " +
        "or rounded pin widens the default radius up to 300 m.",
      inputSchema: {
        ...findShape,
        top: z.number().int().min(1).max(30).default(10),
        verbosity: z.enum(["full", "compact"]).default("full").describe("compact = the same result without the explanatory notes and per-candidate diagnostics (evidence, logOdds, all but the best certificate), as one-line JSON: about a fifth of the size. Use it for routine screening; ask for full when a result needs explaining"),
        include_facade_photos: facadeParam,
      },
    },
    async (a) => {
      const hasPin = a.lat !== undefined || a.lon !== undefined;
      const hasValue = a.energy_kwh_m2 !== undefined || a.co2_kg_m2 !== undefined;
      if (!a.cert_number?.trim() && !a.street?.trim() && !(a.lat !== undefined && a.lon !== undefined) && !a.portal_circles?.length && !hasValue && !a.cross_portal_listings?.length)
        return { content: [{ type: "text", text: "Provide `street`, `lat` + `lon` (the listing's approximate map pin), `portal_circles`, `cert_number`, or `energy_kwh_m2` / `co2_kg_m2`." }], isError: true };
      if (hasPin && (a.lat === undefined || a.lon === undefined))
        return { content: [{ type: "text", text: "`lat` and `lon` must be given together." }], isError: true };
      try {
        const facts = toFacts(a);
        const budget = newBudget(await spentAfterAssets(facts));
        const r = await findListing(facts, a.top, 5, budget);
        return await answer(r, a.verbosity, a.include_facade_photos, budget);
      } catch (e) {
        return { content: [{ type: "text", text: `find_listing_building failed: ${(e as Error).message}` }], isError: true };
      }
    },
  );

  server.registerTool(
    "identify_listing",
    {
      title: "Identify a hidden-address listing in one call (sweeps the whole circle)",
      description:
        "Same inputs as find_listing_building, for a listing with a map pin (lat + lon) and no house number. Runs the paginated radius search to the end by itself — " +
        "several passes with exclude_refs, until every parcel in the circle was examined, the leading candidate is high-confidence, or max_passes is reached — and returns ONE " +
        "ranking merged over all passes, with `sweep` (passes, why it stopped, parcels examined), `calibration.noneOfThese` and each candidate's `absoluteShare`. " +
        "Use it instead of calling find_listing_building repeatedly. Expect 10–20 s per pass. If `sweep.complete` is false, call again with exclude_refs = pagination.nextExcludeRefs. " +
        "Treat only confidence=high as an identified address; otherwise show the top 2–3 as possible buildings and check `anomalies`.",
      inputSchema: {
        ...findShape,
        top: z.number().int().min(1).max(30).default(5),
        max_passes: z.number().int().min(1).max(MAX_PASSES).default(DEFAULT_MAX_PASSES).describe("Most passes to run (each examines up to ~38 new parcels)"),
        stop_at_high: z.boolean().default(true).describe("Stop as soon as the leading candidate is high-confidence"),
        include_facade_photos: facadeParam,
        verbosity: z.enum(["full", "compact"]).default("compact").describe("compact (default here) = no explanatory notes or per-candidate diagnostics; full = everything"),
      },
    },
    async (a) => {
      const hasPin = a.lat !== undefined || a.lon !== undefined;
      const circleListing = a.cross_portal_listings?.some((l) => hasCircle(toListing(l)));
      if ((a.lat === undefined || a.lon === undefined) && !a.portal_circles?.length && !circleListing)
        return { content: [{ type: "text", text: "identify_listing needs `lat` + `lon` (the listing's approximate map pin) or `portal_circles`. With a street or a certificate number, use find_listing_building." }], isError: true };
      if (hasPin && (a.lat === undefined || a.lon === undefined))
        return { content: [{ type: "text", text: "`lat` and `lon` must be given together." }], isError: true };
      try {
        const facts = toFacts(a as FindArgs);
        // With remote passes this invocation searches nothing itself: each pass loads the building index in its own.
        const need = findAssetNeed(facts);
        const spent = await spentAfterAssets(facts, opts.remotePass ? { ...need, parcels: false } : need);
        const local: PassRunner = (f, top) => findListing(f, top, 5, newBudget(spent)) as unknown as Promise<PassResult>;
        // Where the passes run decides how many this invocation can afford.
        const passLimit = opts.remotePass || opts.platformSubrequestLimit === undefined ? undefined : passesAffordable(opts.platformSubrequestLimit, spent, SUBREQUEST_CAP);
        const r = await sweepListing(facts, opts.remotePass ?? local, {
          top: a.top, maxPasses: a.max_passes, stopAtHigh: a.stop_at_high, passLimit,
          how: opts.remotePass ? "one Worker invocation per pass (service binding)" : "in-process",
        });
        if (r.sweep.stoppedBecause === "pass_limit")
          r.warnings.push(`Only ${passLimit} pass(es) fit into this Worker invocation's subrequest limit (${opts.platformSubrequestLimit}). To sweep in one call, bind the Worker to itself as SELF (see wrangler.toml) or, on a plan with a higher limit, set SUBREQUEST_LIMIT.`);
        return await answer(r, a.verbosity, a.include_facade_photos, new Budget(MAX_FACADE_PHOTOS));
      } catch (e) {
        return { content: [{ type: "text", text: `identify_listing failed: ${(e as Error).message}` }], isError: true };
      }
    },
  );

  server.registerTool(
    "record_ground_truth",
    {
      title: "Turn a listing with a known address into a benchmark case",
      description:
        "When a listing shows its full address (street + number), or the address was confirmed by a call or a viewing, pass the listing's facts and the true address here. " +
        "Returns one normalised entry for fixtures/listings.real.json (the benchmark's input): the certificate number and house-number filters are removed, so the case stays blind. " +
        "Nothing is stored by the server and no request is made — append the returned `entry` to your listings file. 50 or more entries are needed before the scoring weights can be fitted.",
      inputSchema: {
        id: z.string().min(2).max(120).describe("Stable id, e.g. 'idealista-113329343'"),
        address: z.string().min(5).max(200).optional().describe("The true address with house number, e.g. 'Carrer de Nicaragua 106, Barcelona'"),
        parcel_ref: z.string().min(14).max(20).optional().describe("The true 14-character cadastral parcel reference, when known (preferred over address)"),
        category: z.string().max(40).optional().describe("Listing type for the per-category results: 'second-hand', 'new-build', 'undivided', 'no-energy'…"),
        note: z.string().max(300).optional(),
        pin: z.object({ lat: z.number(), lon: z.number(), radius_m: z.number().positive().max(500).optional() }).optional().describe("The portal's own approximate pin and circle, when the address was hidden"),
        facts: z.record(z.string(), z.unknown()).describe("The listing's facts with the camelCase names of ListingFacts: areaM2, usableM2, floor, yearBuilt, energyLetter, energyKwhM2, co2KgM2, orientation, description, operation, listedDate, newBuild…"),
      },
    },
    async (a) => {
      try {
        const entry = normaliseListing({ id: a.id, address: a.address, parcelRef: a.parcel_ref, category: a.category, note: a.note, pin: a.pin ? { lat: a.pin.lat, lon: a.pin.lon, radiusM: a.pin.radius_m } : undefined, facts: a.facts });
        return { content: [{ type: "text", text: JSON.stringify({ entry, appendTo: "fixtures/listings.real.json → listings[]", next: "node dist/scripts/benchmark.js --from-listings fixtures/listings.real.json" }, null, 2) }] };
      } catch (e) {
        return { content: [{ type: "text", text: `record_ground_truth failed: ${(e as Error).message}` }], isError: true };
      }
    },
  );

  return server;
}

