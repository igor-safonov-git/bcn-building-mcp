// Ground truth for the benchmark: a listing whose real address is known, in the shape `benchmark.js --from-listings` reads.
// Runtime-agnostic (no Node-only imports): used by the MCP tool record_ground_truth and by the benchmark CLI.
import type { ListingFacts } from "./findListing.js";

/** A listing as collected by hand or by the digest: what the portal shows, plus the address it turned out to be. */
export interface RealListing {
  id: string;
  category?: string;
  note?: string;
  /** The truth: "Carrer de Nicaragua 106, Barcelona" and / or the 14-char parcel reference. */
  address?: string;
  parcelRef?: string;
  /** The portal's own (approximate) pin, when it was recorded. Otherwise a pin is derived from the true position. */
  pin?: { lat: number; lon: number; radiusM?: number };
  /** Listing facts as find_listing_building takes them, WITHOUT street number, certificate number or exact coordinates. */
  facts: ListingFacts;
}

/** Facts that would give the answer away (or only steer one search): never stored in a benchmark case. */
export const LEAKY_FACTS = ["certNumber", "numberFrom", "numberTo", "excludeNumbers", "excludeRefs", "lat", "lon", "radiusM", "crossPortalListings", "portalMetadata", "photoHashes", "fetchListingPages", "widenSnappedPin", "altFloor", "portalCircles", "circleTightening"] as const;
const FACT_KEYS = new Set(["street", "municipality", "postalCode", "areaM2", "areaType", "usableM2", "floor", "yearBuilt", "energyLetter", "energyKwhM2", "co2KgM2", "heatingFuel", "hasElevator", "hasTerrace", "isDuplex", "groundFloorShop", "description", "priceEur", "rooms", "bathrooms", "agencyName", "orientation", "communityFeeEur", "newBuild", "listedDate", "operation"]);

/** Does the text carry a house number ("… 106", "… 106, Barcelona", "… 12B")? */
export const hasHouseNumber = (address: string) => /\d+\s*[A-Za-z]?\s*(,|$)/.test(address.trim());

/**
 * Validate and clean one ground-truth listing: an id and a truth (address with a number, or a 14-char parcel reference) are
 * required; leaky and unknown facts are dropped; a street that still carries the house number is cut back to the street. Pure.
 */
export function normaliseListing(l: { id: string; address?: string; parcelRef?: string; category?: string; note?: string; pin?: RealListing["pin"]; facts: Record<string, unknown> }): RealListing {
  const id = l.id?.trim();
  if (!id) throw new Error("id is required");
  const parcelRef = l.parcelRef?.replace(/\s/g, "").toUpperCase().slice(0, 14);
  if (parcelRef !== undefined && !/^[0-9A-Z]{14}$/.test(parcelRef)) throw new Error(`parcel_ref must be a 14-character cadastral reference (got "${l.parcelRef}")`);
  const address = l.address?.replace(/\s+/g, " ").trim();
  if (!parcelRef && !address) throw new Error("give the true address (with house number) or the parcel reference");
  if (!parcelRef && address && !hasHouseNumber(address)) throw new Error(`the address needs a house number to be a ground truth (got "${address}")`);
  const facts: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(l.facts ?? {})) {
    if (v === undefined || v === null || v === "" || !FACT_KEYS.has(k)) continue;
    facts[k] = k === "street" && typeof v === "string" ? v.replace(/[\s,]+\d+\s*[A-Za-z]?\s*$/, "").trim() : v;
  }
  return {
    id,
    ...(l.category?.trim() ? { category: l.category.trim() } : {}),
    ...(l.note?.trim() ? { note: l.note.trim() } : {}),
    ...(address ? { address } : {}),
    ...(parcelRef ? { parcelRef } : {}),
    ...(l.pin && Number.isFinite(l.pin.lat) && Number.isFinite(l.pin.lon) ? { pin: { lat: l.pin.lat, lon: l.pin.lon, ...(l.pin.radiusM ? { radiusM: l.pin.radiusM } : {}) } } : {}),
    facts: facts as ListingFacts,
  };
}

/** Add (or replace, by id) a listing in a listings file's content; the list stays sorted by id so diffs are small. Pure. */
export function addListing(file: { description?: string; listings: RealListing[] } | RealListing[] | undefined, l: RealListing): { description?: string; listings: RealListing[] } {
  const base = Array.isArray(file) ? { listings: file } : file ?? { listings: [] };
  const listings = [...base.listings.filter((x) => x.id !== l.id), l].sort((a, b) => a.id.localeCompare(b.id));
  return { ...base, listings };
}
