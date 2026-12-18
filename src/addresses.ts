// One building, several addresses: corner buildings are labelled "CL INDEPENDENCIA 279" by the Cadastre while their energy
// certificates say "Carrer Valencia 568". These helpers collect every known form from data already fetched.
import { streetTokens } from "./findListing.js";

/** "CL VALENCIA" + "0568" -> "CL VALENCIA 568". */
export function formatAddress(street?: string, portal?: string): string | undefined {
  const s = street?.trim();
  const n = portal?.trim().replace(/^0+(?=\d)/, "");
  return s && n && n !== "0" ? `${s} ${n}` : undefined;
}

/** Same street (ignoring street type, accents, case) + same house number = same address. */
function addressKey(a: string): string {
  const m = /^(.*?)[\s,]+0*(\d+\s*[A-Za-z]?)\s*$/.exec(a.trim());
  const street = streetTokens(m ? m[1] : a).join(" ");
  return m ? `${street}|${m[2].replace(/\s/g, "").toUpperCase()}` : street;
}

/** Distinct addresses, first spelling wins, order preserved. */
export function mergeAddresses(...lists: (readonly (string | undefined)[] | undefined)[]): string[] {
  const seen = new Map<string, string>();
  for (const a of lists.flatMap((l) => l ?? [])) {
    if (!a?.trim()) continue;
    const k = addressKey(a);
    if (k && !seen.has(k)) seen.set(k, a.trim());
  }
  return [...seen.values()];
}

export const cadastreAddressesOf = (units: readonly { street?: string; portal?: string }[] | undefined) =>
  mergeAddresses((units ?? []).map((u) => formatAddress(u.street, u.portal)));
