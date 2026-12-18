// Open-data enrichment of the ranked candidates (runs after every mode of find_listing_building):
//   address points (Cadastre INSPIRE AD)  ->  walking-time POI constraints (static transit data)  ->  HUT registry
//   ->  ground-floor premises census (shop clues)  ->  elevator / ITE hints  ->  likelihood-ratio posterior.
// Everything here is best effort: a failed or budget-refused lookup adds a warning and leaves the ranking as it was.
// Each lookup is ONE request for all candidates (bbox / IN-list), charged to the shared Budget.
// Tourist flats are informational unless the caller sets avoidTouristFlats: true.
import { Budget, BudgetExceededError } from "./http.js";
import { CandidateBuilding, ListingFacts, setExtraEvidence, compareBuildings } from "./findListing.js";
import { ev, LR_TABLE, annotateBayes } from "./bayes.js";
import { distanceM } from "./geo.js";
import { fetchAddresses, AddressPoint } from "./cadastreAddress.js";
import { parsePoiText, parseShopText, evaluatePoi, poiPoints, transitLoaded, splitPlaceName, PoiConstraint } from "./poi.js";
import { fetchHutInBBox, hutAt, hutPenalty, fetchLocalsByParcels, shopVerdict, iteStatus, elevatorLikelihood, elevatorPoints } from "./openData.js";
import { EnergyCert } from "./icaen.js";
import { mergeAddresses } from "./addresses.js";

/** Keep this many subrequests for the core search before spending any on enrichment. */
export const ENRICH_RESERVE = 4;
const MAX_ENRICHED = 12;
const MAX_SPAN_M = 2000;

export interface Enrichment {
  poiConstraints: PoiConstraint[];
  shops: string[];
  addressPoints: "used" | "skipped" | "unavailable";
  touristFlats: "checked" | "skipped" | "unavailable";
  groundFloorCensus: "checked" | "skipped" | "unavailable";
}

export const emptyEnrichment = (): Enrichment => ({ poiConstraints: [], shops: [], addressPoints: "skipped", touristFlats: "skipped", groundFloorCensus: "skipped" });

interface Enrichable { candidates: CandidateBuilding[]; warnings: string[]; subrequestsUsed: number }

const dedupe = (xs: string[]) => [...new Set(xs)];

function addPts(b: CandidateBuilding, pts: number, reasons: string[]) {
  if (pts) { b.bestScore += pts; b.score = b.bestScore; }
  if (reasons.length) b.reasons = dedupe([...(b.reasons ?? []), ...reasons]);
}

const withPos = (bs: CandidateBuilding[]) => bs.filter((b) => b.lat !== undefined && b.lon !== undefined);

function bounds(bs: CandidateBuilding[], padM = 40) {
  const lats = bs.map((b) => b.lat!), lons = bs.map((b) => b.lon!);
  const dLat = padM / 111_320;
  const dLon = padM / (111_320 * Math.cos((lats[0] * Math.PI) / 180));
  return { south: Math.min(...lats) - dLat, north: Math.max(...lats) + dLat, west: Math.min(...lons) - dLon, east: Math.max(...lons) + dLon };
}
const span = (b: ReturnType<typeof bounds>) => distanceM(b.south, b.west, b.north, b.east);

const isBarcelona = (f: ListingFacts, bs: CandidateBuilding[]) => {
  const m = f.municipality?.trim();
  if (m) return /^barcelona$/i.test(m.normalize("NFD").replace(/[\u0300-\u036f]/g, ""));
  // Majority vote: the register has mis-located rows (another town's certificate with Barcelona coordinates).
  const towns = bs.flatMap((b) => (b.matches ?? []).map((x) => x.cert.municipality).filter((x): x is string => !!x));
  return towns.filter((t) => /^barcelona$/i.test(t)).length * 2 >= towns.length;
};

const budgetWarn = (warnings: string[], budget: Budget, what: string) => warnings.push(`Subrequest budget (${budget.cap}) reached: ${what} skipped.`);

/** Run the enrichment. Mutates and re-sorts `r.candidates`. `mode === "cert_number"` keeps the (conclusive) confidence untouched. */
export async function enrichListing<R extends Enrichable>(r: R, f: ListingFacts, budget: Budget, opts: { certNumber?: boolean; skipPoi?: PoiConstraint[] } = {}): Promise<R & { enrichment: Enrichment }> {
  const cands = r.candidates;
  const warnings = r.warnings;
  const top = cands.slice(0, MAX_ENRICHED);
  const poiConstraints = [...(f.poiConstraints ?? []), ...parsePoiText(f.description)]
    .flatMap((c) => splitPlaceName(c.name).map((name) => ({ ...c, name }))) // "Sagrera y Fabra i Puig" -> two stations
    .filter((c, i, a) => a.findIndex((x) => x.name.toLowerCase() === c.name.toLowerCase()) === i)
    // names that are really part of an amenity ("near Mercat de X") are scored by the spatial map instead
    .filter((c) => !opts.skipPoi?.some((s) => c.source === "text" && s.name === c.name));
  const shops = dedupe([f.groundFloorShop?.trim(), ...parseShopText(f.description)].filter((x): x is string => !!x));
  const info: Enrichment = { poiConstraints, shops, addressPoints: "skipped", touristFlats: "skipped", groundFloorCensus: "skipped" };
  const enough = () => budget.remaining > ENRICH_RESERVE;

  // 1. Cadastre address points: official entrance coordinates + "does this portal exist?"
  const needAd = (poiConstraints.length > 0 || !!f.street) && withPos(top).some((b) => b.parcelRef);
  if (needAd && enough()) {
    const pos = withPos(top).filter((b) => b.parcelRef);
    const box = bounds(pos, 60);
    if (span(box) <= 700) {
      try {
        const points = await fetchAddresses(box, budget);
        const byRef = new Map<string, AddressPoint[]>();
        for (const p of points) byRef.set(p.parcelRef, [...(byRef.get(p.parcelRef) ?? []), p]);
        for (const b of pos) {
          const list = byRef.get(b.parcelRef!.slice(0, 14));
          if (!list?.length) continue;
          const want = b.number.replace(/\D/g, "");
          const exact = list.filter((p) => p.portal.replace(/\D/g, "") === want);
          const pick = (exact.length ? exact : list).sort((x, y) => (x.specification === "Entrance" ? 0 : 1) - (y.specification === "Entrance" ? 0 : 1))[0];
          b.addressPoint = { lat: pick.lat, lon: pick.lon, portal: pick.portal, street: pick.street, verified: exact.length > 0 };
          b.lat = pick.lat;
          b.lon = pick.lon;
        }
        info.addressPoints = "used";
      } catch (e) {
        info.addressPoints = "unavailable";
        if (e instanceof BudgetExceededError) budgetWarn(warnings, budget, "Cadastre address-point lookup");
        else warnings.push("Cadastre address-point service (wfsAD) unavailable — portals not validated.");
      }
    }
  }

  // 2. Walking-time / proximity constraints
  if (poiConstraints.length) {
    if (!transitLoaded()) warnings.push("Proximity clues found in the listing text, but the transit data (transit.json.gz) is not loaded — they were not scored.");
    else {
      for (const b of withPos(cands)) {
        const evals = poiConstraints.map((c) => evaluatePoi(c, b.lat!, b.lon!));
        b.poi = evals.map((e) => ({ claimed: e.constraint.name, place: e.place, distanceM: e.distanceM, verdict: e.verdict }));
        const pp = poiPoints(evals);
        addPts(b, pp.pts, pp.reasons);
        for (const e of evals) {
          if (!e.resolved) continue;
          setExtraEvidence(b, ev(`near ${e.place}: ${e.verdict}`, e.verdict === "within" ? LR_TABLE.poiWithin : e.verdict === "near" ? LR_TABLE.poiNear : LR_TABLE.poiOutside));
        }
      }
      const unresolved = poiConstraints.filter((c) => !withPos(cands).some((b) => b.poi?.some((p) => p.claimed === c.name && p.place)));
      if (unresolved.length) warnings.push(`Could not place ${unresolved.map((c) => `"${c.name}"`).join(", ")} on the transit map — proximity not scored.`);
    }
  }

  const barcelona = isBarcelona(f, cands);

  // 3. Tourist flats (HUT registry): always reported; scored only when the caller asks to avoid them. Whenever the check
  // does not happen, a warning says so.
  budget.release(); // radius mode held subrequests back for this lookup
  const hutAffordable = enough() || ("coverage" in r && budget.remaining >= 1);
  const notApplied = f.avoidTouristFlats === true ? " avoid_tourist_flats was NOT applied." : "";
  if (top.length && !barcelona) warnings.push(`Tourist-flat (HUT) check skipped: the registry only covers the city of Barcelona.${notApplied}`);
  else if (top.length && !withPos(top).length) warnings.push(`Tourist-flat (HUT) check skipped: no candidate has coordinates.${notApplied}`);
  else if (top.length && !hutAffordable) warnings.push(`Subrequest budget (${budget.cap}) reached: tourist-flat (HUT) check skipped.${notApplied}`);
  else if (top.length) {
    let pos = withPos(cands);
    if (span(bounds(pos, 60)) > MAX_SPAN_M) pos = withPos(top);
    const box = bounds(pos, 60);
    try {
      let huts = span(box) <= MAX_SPAN_M ? await fetchHutInBBox(box, budget) : undefined;
      if (span(box) > MAX_SPAN_M) warnings.push(`Candidates are spread over more than 2 km: tourist-flat (HUT) check skipped.${notApplied}`);
      if (huts) {
        info.touristFlats = "checked";
        for (const b of pos) {
          // a corner building is registered under either of its streets
          const near = [...new Set(mergeAddresses([b.address], b.cadastreAddresses, b.icaenAddresses).flatMap((a) => hutAt(huts!, a)))];
          const cadFlats = (b.cadastre as { residentialFlats?: number } | undefined)?.residentialFlats;
          const v = hutPenalty(near.length, cadFlats);
          const registrations = near.map((h) => h.register).filter((x): x is string => !!x).slice(0, 5);
          b.touristFlats = { count: v.count, ...(v.share !== undefined ? { share: Math.round(v.share * 100) / 100 } : {}), ...(registrations.length ? { registrations } : {}) };
          if (v.pts && f.avoidTouristFlats === true && !opts.certNumber) {
            addPts(b, v.pts, v.why ? [v.why] : []);
            setExtraEvidence(b, ev(`${v.count} tourist flats (HUT)`, v.pts <= -6 ? LR_TABLE.hutHeavy : LR_TABLE.hutSome));
          }
        }
      } else if (span(box) <= MAX_SPAN_M) {
        info.touristFlats = "unavailable";
        warnings.push(`Tourist-flat registry (Open Data BCN) unavailable — HUT check skipped.${notApplied}`);
      }
    } catch (e) {
      info.touristFlats = "unavailable";
      if (e instanceof BudgetExceededError) budgetWarn(warnings, budget, "tourist-flat (HUT) check");
    }
  }

  // 4. Ground-floor premises census
  const refs = top.map((b) => b.parcelRef).filter((x): x is string => !!x);
  if (shops.length && barcelona && refs.length && enough()) {
    try {
      const locals = await fetchLocalsByParcels(refs, budget);
      if (locals) {
        info.groundFloorCensus = "checked";
        for (const b of top) {
          if (!b.parcelRef) continue;
          const here = locals.filter((l) => l.parcelRef === b.parcelRef!.slice(0, 14));
          const verdicts = shops.map((s) => ({ s, v: shopVerdict(s, here) }));
          const best = verdicts.find((x) => x.v.sig === "match") ?? verdicts[0];
          b.groundFloor = { activities: dedupe(here.map((l) => l.activity)).slice(0, 6), ...(best.v.matched ? { match: best.v.matched.activity } : {}) };
          addPts(b, best.v.pts, [best.v.why]);
          setExtraEvidence(b, ev(`ground-floor shop ${best.s}: ${best.v.sig}`, best.v.sig === "match" ? LR_TABLE.shopMatch : best.v.sig === "other" ? LR_TABLE.shopOther : LR_TABLE.shopNone));
        }
      } else {
        info.groundFloorCensus = "unavailable";
        warnings.push("Ground-floor premises census (Open Data BCN) unavailable — shop clue not scored.");
      }
    } catch (e) {
      info.groundFloorCensus = "unavailable";
      if (e instanceof BudgetExceededError) budgetWarn(warnings, budget, "ground-floor premises census");
    }
  }

  // 5. Elevator + ITE hints (pure: Cadastre floors + ICAEN ITE codes)
  for (const b of cands) {
    const floors = (b.cadastre as { residentialFloors?: string[] } | undefined)?.residentialFloors;
    const certs: EnergyCert[] = (b.matches ?? []).map((m) => m.cert);
    if (certs.length) b.ite = iteStatus(certs, b.cadastreYear ?? certs[0].yearBuilt);
    if (floors?.length) b.elevator = { likelihood: elevatorLikelihood(floors) };
    const ep = elevatorPoints(f.hasElevator, floors);
    if (ep.pts) {
      addPts(b, ep.pts, ep.why ? [ep.why] : []);
      setExtraEvidence(b, ev("elevator vs Cadastre floors", ep.pts > 0 ? LR_TABLE.elevatorLikely : LR_TABLE.elevatorUnlikely));
    }
  }

  cands.sort(compareBuildings);
  annotateBayes(cands, { certNumber: opts.certNumber });
  r.subrequestsUsed = budget.used;
  return Object.assign(r, { enrichment: info });
}
