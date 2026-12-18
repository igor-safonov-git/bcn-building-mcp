// Value-only modes of find_listing_building (no street, no map pin):
//  - cert_number: direct lookup of one ICAEN registration number (num_cas).
//  - value search: every residential certificate whose kWh/m² and/or CO₂ match (±2 % / ±0.05 min) in a municipality /
//    postcodes, grouped by building, rarity-weighted, and the top buildings verified against the Cadastre.
// All outbound requests are charged to one Budget (hard cap 45 < Cloudflare's 50).
import { Budget, BudgetExceededError, mapLimit, CADASTRE_CONCURRENCY } from "./http.js";
import { certsByNumber, certsByValue, normaliseCertNumber } from "./icaen.js";
import { queryRef, facadePhotoUrl, sedeUrl } from "./cadastre.js";
import { distanceM } from "./geo.js";
import { cadastreAddressesOf } from "./addresses.js";
import {
  ListingFacts, CandidateBuilding, CandidateCert, Signals, rank, scoreCert, confidenceFor, houseNumber,
  computeRarity, rarityScope, applyRarity, capSharedExactPair, roundScore, energyDeviation, compareBuildings,
} from "./findListing.js";
import { analyseParcel } from "./listingRadius.js";

const RESERVE = 2;
/** Max parcels verified against the Cadastre in value-only mode (1 request each). */
export const VALUE_VERIFY_MAX = 20;

type Built = CandidateBuilding & { _all?: CandidateCert[] };

const NOTE =
  "Deterministic for the same data. Confirm visually with facadePhoto (Cadastre image) or Street View. " +
  "confidence: high = kWh/m² and CO₂ both match one certificate exactly, or only one building matches the pair (unless the Cadastre shows the claimed floor does not exist), " +
  "or an exact certificate number; medium = a ±2% near-match shared by several buildings, or one energy figure plus another fact; low = weaker.";

/** Re-score one building with Cadastre facts (year, floor exists, m² on floor). Mutates `b`. */
function enrichWithCadastre(b: Built, f: ListingFacts, units: Parameters<typeof analyseParcel>[0]) {
  const an = analyseParcel(units, f);
  const all = (b._all ?? b.matches).map((m) => ({ ...m, ...scoreCert(m.cert, f, an.year) }));
  all.sort((p, q) => q.score - p.score || (p.cert.id ?? "").localeCompare(q.cert.id ?? ""));
  const flags = new Set<string>();
  for (const m of all) if (an.year && m.cert.yearBuilt && Math.abs(m.cert.yearBuilt - an.year) > 3) flags.add(`ICAEN says ${m.cert.yearBuilt}, Cadastre says ${an.year}`);
  const parcelSig: Signals = { floorExists: an.floorExists, m2OnFloor: an.m2OnFloor };
  const conf = confidenceFor(all[0]?.signals, parcelSig, f);
  b.matches = all.slice(0, 3);
  b.bestScore = roundScore((all[0]?.score ?? 0) + an.points);
  b.score = b.bestScore;
  b.reasons = [...new Set([...(all[0]?.reasons ?? []), ...an.reasons])];
  b.confidence = conf.confidence;
  b.confidenceWhy = conf.why;
  b.signals = { ...(all[0]?.signals ?? {}), ...parcelSig };
  if (all[0]) b.energyDeviation = energyDeviation(all[0].cert, f);
  b.cadastreYear = an.year;
  b.cadastreAddresses = cadastreAddressesOf(units);
  b.source = "icaen+cadastre";
  b.cadastre = {
    year: an.year,
    residentialFlats: an.residentialFlats,
    nonFlatUnitsExcluded: an.excludedUnits,
    residentialFloors: an.floors,
    claimedFloorExists: an.floorExists,
    claimedFloorFlatsM2: an.claimedFlatsM2,
    examined: true,
  };
  if (flags.size) b.yearFlags = [...flags].slice(0, 3);
}

const withLinks = (b: Built) => {
  if (b.parcelRef) {
    b.facadePhoto = facadePhotoUrl(b.parcelRef);
    b.cadastreLink = sedeUrl(b.parcelRef);
  }
  return b;
};

function pinDistance(f: ListingFacts, b: Built) {
  if (f.lat === undefined || f.lon === undefined) return;
  const ds = (b._all ?? b.matches).map((m) => m.cert).filter((c) => c.lat !== undefined && c.lon !== undefined).map((c) => distanceM(f.lat!, f.lon!, c.lat!, c.lon!));
  if (ds.length) b.distanceM = Math.round(Math.min(...ds));
}

/** Direct lookup of an ICAEN registration number. */
export async function findByCertNumber(f: ListingFacts, topBuildings: number, budget: Budget) {
  const warnings: string[] = [];
  const wanted = normaliseCertNumber(f.certNumber!);
  let certs: Awaited<ReturnType<typeof certsByNumber>> = [];
  try {
    certs = await certsByNumber(wanted, budget);
  } catch (e) {
    if (e instanceof BudgetExceededError) warnings.push(`Subrequest budget (${budget.cap}) reached: ICAEN lookup skipped.`);
    else throw e;
  }
  // Direct hits ignore number_from/to and exclusions: the number identifies the certificate.
  const direct: ListingFacts = { ...f, street: undefined, excludeNumbers: undefined, numberFrom: undefined, numberTo: undefined };
  const buildings = rank(certs, direct, Math.max(1, topBuildings)) as Built[];
  for (const b of buildings) {
    withLinks(b);
    pinDistance(f, b);
    b.confidence = "high";
    b.confidenceWhy = `ICAEN certificate number ${wanted} matches exactly`;
    b.reasons = [`ICAEN certificate number ${certs[0]?.id ?? wanted} matches`, ...(b.reasons ?? [])];
    if (b.parcelRef && budget.remaining > RESERVE) {
      try {
        const base = await queryRef(b.parcelRef, budget);
        const units = base.units.length ? base.units : base.list;
        if (units.length) {
          const conf = b.confidence;
          const why = b.confidenceWhy;
          const keep = b.reasons;
          enrichWithCadastre(b, f, units);
          // The registration number is authoritative: keep high and the number reason; Cadastre only adds facts and flags.
          b.confidence = conf;
          b.confidenceWhy = why;
          b.reasons = [...new Set([...keep, ...(b.reasons ?? [])])];
          if ((b.cadastre as { claimedFloorExists?: string } | undefined)?.claimedFloorExists === "no")
            warnings.push(`Cadastre shows no floor ${f.floor} in this building although the certificate number matches — check the floor in the listing.`);
        }
      } catch (e) {
        if (e instanceof BudgetExceededError) warnings.push(`Subrequest budget (${budget.cap}) reached: Cadastre verification skipped.`);
        else warnings.push(`Cadastre verification failed for ${b.parcelRef}: ${(e as Error).message}`);
      }
    }
    delete b._all;
  }
  if (!certs.length) warnings.push(`No ICAEN certificate with number "${wanted}" was found.`);
  return {
    query: f,
    mode: "cert_number" as const,
    certificatesMatched: certs.length,
    candidates: buildings,
    warnings,
    subrequestsUsed: budget.used,
    subrequestBudget: budget.cap,
    note: NOTE,
  };
}

/** No street and no pin: search the register by kWh/m² and/or CO₂ (+ municipality / postcodes). */
export async function findByValue(f: ListingFacts, topBuildings: number, budget: Budget, reserve = 0) {
  const warnings: string[] = [];
  const scope = rarityScope(f, "value");
  let certs: Awaited<ReturnType<typeof certsByValue>>["certs"] = [];
  let truncated = false;
  let searched = false;
  try {
    const r = await certsByValue({ energyKwhM2: f.energyKwhM2, co2KgM2: f.co2KgM2, municipality: f.municipality, postalCode: f.postalCode }, { budget });
    certs = r.certs;
    truncated = r.truncated;
    searched = true;
  } catch (e) {
    if (e instanceof BudgetExceededError) warnings.push(`Subrequest budget (${budget.cap}) reached: ICAEN lookup skipped.`);
    else throw e;
  }
  if (truncated) warnings.push("ICAEN returned the maximum number of rows — add co2_kg_m2 / postal_code to narrow the search; rarity weighting was skipped.");
  if (f.energyKwhM2 === undefined || f.co2KgM2 === undefined)
    warnings.push("Only one of energy_kwh_m2 / co2_kg_m2 given: many buildings can match — pass both (or postal_code) to get a near-unique fingerprint.");

  const figures = [f.energyKwhM2 !== undefined ? `energy_kwh_m2 ${f.energyKwhM2}` : "", f.co2KgM2 !== undefined ? `co2_kg_m2 ${f.co2KgM2}` : ""].filter(Boolean).join(", ");
  // nothing in the whole town (no postcode restriction): the figures are unusable
  const ignoredEnergy = searched && !certs.length && !truncated && !f.postalCode
    ? { ...(f.energyKwhM2 !== undefined ? { energy_kwh_m2: f.energyKwhM2 } : {}), ...(f.co2KgM2 !== undefined ? { co2_kg_m2: f.co2KgM2 } : {}), reason: `no ICAEN certificate in ${scope} matches` }
    : undefined;
  if (searched && !certs.length)
    warnings.push(`No ICAEN certificate matched those energy figures (${figures}) in ${scope}. The listing's values may be rounded, estimated or not yet registered in ICAEN${ignoredEnergy ? " (ignore them)" : ""} — try a radius search (lat + lon + radius_m) or a street search instead.`);

  const wide = Math.max(topBuildings, VALUE_VERIFY_MAX);
  let ranked = rank(certs, f, wide * 3) as Built[];
  const rarity = truncated ? undefined : computeRarity(certs, f, scope);
  // Verify against the Cadastre in score order, after a first rarity pass so the best candidates are examined first.
  ranked = applyRarity(ranked, rarity) as Built[];
  const toVerify = ranked.filter((b) => b.parcelRef).slice(0, Math.min(wide, Math.max(0, budget.remaining - RESERVE - reserve)));
  let verified = 0;
  await mapLimit(toVerify, CADASTRE_CONCURRENCY, async (b) => {
    try {
      const base = await queryRef(b.parcelRef!, budget);
      const units = base.units.length ? base.units : base.list;
      if (units.length) { enrichWithCadastre(b, f, units); verified++; }
    } catch (e) {
      if (e instanceof BudgetExceededError) warnings.push(`Subrequest budget (${budget.cap}) reached: Cadastre verification skipped for some candidates.`);
      else warnings.push(`Cadastre verification failed for ${b.parcelRef}: ${(e as Error).message}`);
    }
  });
  if (budget.refused) warnings.push(`${budget.refused} request(s) were refused by the subrequest budget; results may be incomplete.`);
  // enrichWithCadastre rebuilt scores/reasons for verified buildings -> apply rarity again to those only (others still hold the first pass).
  applyRarity(toVerify.filter((b) => b.cadastre), rarity);
  capSharedExactPair(ranked, certs, f);
  const final = ranked.sort(compareBuildings).slice(0, topBuildings);
  final.forEach((b) => { withLinks(b); pinDistance(f, b); delete b._all; });
  if (certs.length && !final.length)
    warnings.push(`No candidates: ${certs.length} ICAEN certificate(s) matched those energy figures, but all were ruled out by exclude_numbers / number_from / number_to. Loosen those, or try a radius search (lat + lon + radius_m) or a street search instead.`);

  return {
    query: f,
    mode: "value" as const,
    ...(ignoredEnergy ? { ignoredEnergy } : {}),
    scope,
    certificatesMatched: certs.length,
    buildingsMatched: new Set(certs.map((c) => c.cadastralRef?.slice(0, 14) || `#${c.address ?? houseNumber(c)}`)).size,
    parcelsVerified: verified,
    candidates: final,
    warnings,
    subrequestsUsed: budget.used,
    subrequestBudget: budget.cap,
    note: NOTE,
  };
}
