// Cadastre INSPIRE Addresses (WFS `wfsAD.aspx`, ad:Address): one feature per portal / entrance with the
// official address point (EPSG:4326), the street designator number and — in the localId — the 14-char parcel reference
// ("08.900.1853.253.1040501DF3814A" = province.municipality.street.portal.parcel).
// Used to turn a street + house number into a clean parcel / coordinate, and to validate that a portal exists.
import { getText, Budget } from "./http.js";
import { cached, throttle } from "./cache.js";
import type { BBox } from "./geo.js";
import { deaccent } from "./findListing.js";

const WFS_AD = "https://ovc.catastro.meh.es/INSPIRE/wfsAD.aspx";

export interface AddressPoint {
  parcelRef: string; // 14 chars
  portal: string; // "253", "12B" is not distinguished by the Cadastre here (designator only)
  street?: string; // "CL MARINA" (Cadastre street type + name), when the thoroughfare feature is in the response
  postalCode?: string;
  lat: number;
  lon: number;
  specification?: string; // "Entrance" | "Parcel" | ...
}

export const addressesUrl = (b: BBox) =>
  `${WFS_AD}?service=wfs&version=2.0.0&request=GetFeature&typenames=ad:Address&srsName=EPSG:4326&bbox=` +
  [b.south, b.west, b.north, b.east].map((x) => x.toFixed(6)).join(",");

/** Parse a wfsAD GetFeature response (regex scan, like parseBuildingsGml). Pure. */
export function parseAddressGml(gml: string): AddressPoint[] {
  const names = new Map<string, string>();
  for (const block of gml.split("<ad:ThoroughfareName ").slice(1)) {
    const id = /gml:id="([^"]+)"/.exec(block)?.[1];
    const text = /<gn:text>([^<]+)<\/gn:text>/.exec(block)?.[1]?.trim();
    if (id && text) names.set(id, text);
  }
  const postal = new Map<string, string>();
  for (const block of gml.split("<ad:PostalDescriptor ").slice(1)) {
    const id = /gml:id="([^"]+)"/.exec(block)?.[1];
    const code = /<ad:postCode>\s*(\d{4,5})\s*<\/ad:postCode>/.exec(block)?.[1];
    if (id && code) postal.set(id, code.padStart(5, "0"));
  }
  const out: AddressPoint[] = [];
  for (const block of gml.split("<ad:Address ").slice(1)) {
    const local = /<base:localId>([^<]+)<\/base:localId>/.exec(block)?.[1]?.trim();
    const pos = /<gml:pos>\s*([\d.+-]+)\s+([\d.+-]+)\s*<\/gml:pos>/.exec(block);
    const portal = /<ad:LocatorDesignator>\s*<ad:designator>([^<]+)<\/ad:designator>/.exec(block)?.[1]?.trim();
    const ref = local?.split(".").pop();
    if (!ref || ref.length < 14 || !pos || !portal) continue;
    const comps = [...block.matchAll(/xlink:href="#([^"]+)"/g)].map((m) => m[1]);
    const tn = comps.find((c) => c.includes(".TN."));
    const pd = comps.find((c) => c.includes(".PD."));
    out.push({
      parcelRef: ref.slice(0, 14).toUpperCase(),
      portal: portal.toUpperCase(),
      street: tn ? names.get(tn) : undefined,
      postalCode: pd ? postal.get(pd) : undefined,
      lat: +pos[1],
      lon: +pos[2],
      specification: /<ad:specification>([^<]+)<\/ad:specification>/.exec(block)?.[1]?.trim(),
    });
  }
  return out;
}

/** Address points inside a bbox (1 subrequest, cached). */
export async function fetchAddresses(b: BBox, budget?: Budget): Promise<AddressPoint[]> {
  const url = addressesUrl(b);
  return cached(`wfsad:${url}`, async () => {
    await throttle();
    const text = await getText(url, 30000, budget, { retryTimeouts: false });
    if (text.includes("<ExceptionReport")) throw new Error("Cadastre WFS-AD returned an exception");
    return parseAddressGml(text);
  }, { budget });
}

const streetKey = (s?: string) =>
  deaccent(s ?? "")
    .toUpperCase()
    .replace(/^(CL|AV|PS|PZ|PL|RB|TR|GV|RD|CM)\s+/, "")
    .replace(/[^A-Z0-9]+/g, " ")
    .trim();

/**
 * Pick the address point for "street + number" among `points` (e.g. fetched around a map pin). A portal like "12B" matches the
 * numeric designator "12". Returns the point nearest to `near` when several entrances exist. Pure.
 */
export function resolvePortal(points: AddressPoint[], streetTokens: string[], portal: string, near?: { lat: number; lon: number }): AddressPoint | undefined {
  const want = portal.replace(/\D/g, "");
  const hits = points.filter((p) => {
    if (p.portal.replace(/\D/g, "") !== want) return false;
    const k = streetKey(p.street);
    return streetTokens.every((t) => k.includes(deaccent(t).toUpperCase()));
  });
  if (!hits.length) return undefined;
  const entrance = hits.filter((h) => h.specification === "Entrance");
  const pool = entrance.length ? entrance : hits;
  if (!near) return pool[0];
  const d = (p: AddressPoint) => (p.lat - near.lat) ** 2 + (p.lon - near.lon) ** 2;
  return [...pool].sort((a, b) => d(a) - d(b))[0];
}

/** Does the Cadastre know this portal on that street near the pin? Used to sanity-check ICAEN house numbers. */
export function portalExists(points: AddressPoint[], streetTokens: string[], portal: string): boolean {
  return !!resolvePortal(points, streetTokens, portal);
}
