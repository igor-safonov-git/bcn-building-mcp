// Radius mode of find_listing_building: the portal shows an approximate pin but hides the house number.
//
// Pipeline (all outbound requests are charged to one Budget, hard cap 45 < Cloudflare's 50):
//  1. ICAEN certificates inside the circle (numeric latitud/longitud bbox + exact distance filter): 1–2 requests.
//  2. Cadastre INSPIRE WFS bu:Building by bbox (1–4 tiles): every parcel in the circle with year, dwellings,
//     units, gross area — the "cheap bulk call". Parcels that cannot match (year > 5 off, fewer dwellings than the
//     claimed floor needs) are dropped before any per-parcel call.
//  3. Consulta_DNPRC for the shortlisted parcels (≤ 30, 1 request each; returns every unit with floor, use, m², year):
//     does the claimed floor exist? what are the residential flats on it (garages/storage/basements excluded)?
//     Only if a parcel's list lacks use/area do the top-5 candidates get capped per-unit fallback reads.
//  4. Score, dedupe by 14-char parcel ref (merging ICAEN + Cadastre reasons), attach confidence, rank.
import { Budget, BudgetExceededError, SUBREQUEST_CAP, mapLimit, CADASTRE_CONCURRENCY } from "./http.js";
import { certsInRadius } from "./icaen.js";
import { peek, seed, bundleGet, bundlePut } from "./cache.js";
import {
  fetchBuildings, ParcelFeature, queryRef, buildingFromRef, CadastreUnit, isResidentialFlat, isBasementFloor,
  facadePhotoUrl, sedeUrl, unitListKey,
} from "./cadastre.js";
import { cadastreAddressesOf, mergeAddresses } from "./addresses.js";
import { bboxAround, tileBBox, distanceM, distToBBox } from "./geo.js";
import {
  ListingFacts, CandidateBuilding, CandidateCert, Signals, rank, scoreCert, confidenceFor, yearPoints, floorCode, usableArea, builtArea,
  numberAllowed, streetTokens, deaccent, buildWhere, houseNumber, DEFAULT_RADIUS_M, MAX_RADIUS_M,
  computeRarity, rarityScope, applyRarity, energyDeviation, ignoreUnmatchedEnergy
} from "./findListing.js";
import { resolveAnchors, withinAnchors } from "./searchNarrowing.js";
import { assessPin, centroidPoints, inspectMetadata, PinQuality, PinSignals } from "./portalMetadata.js";

/** Max parcels that get a Consulta_DNPRC call (38 + ICAEN 1 + WFS 4 + HUT 1 stays < 45); the top DETAIL_TOP of them may also get per-unit fallback reads. */
export const MAX_PARCEL_DETAIL = 38;
export const DETAIL_TOP = 5;
export const UNITS_PER_FALLBACK = 6;
const RESERVE = 2; // requests kept free after the planned work
/** Requests no earlier step may spend: the tourist-flat (HUT) lookup plus its two retries. */
export const HUT_HOLD = 3;
/** Cap on unit lists analysed per call (CPU); lists already cached cost no subrequest, so repeat calls reach further. */
export const MAX_EXAMINED = 90;
const nearBarcelona = (lat: number, lon: number) => lat >= 41.25 && lat <= 41.55 && lon >= 1.95 && lon <= 2.35;
/** Added when the Cadastre confirms exact year_built + claimed floor + fitting flat size. */
export const EXACT_STRUCTURE_BONUS = 15;

// ---------- pure helpers ----------
export interface ParcelAnalysis {
  year?: number;
  residentialFlats: number;
  excludedUnits: number; // garages / storage / shops / basement flats not counted as flats
  usesRead: boolean;
  floors: string[]; // residential floor codes, in building order
  topFloor?: number; // highest numbered floor (ático counts as +1)
  claimedFloor?: string;
  floorExists: NonNullable<Signals["floorExists"]>;
  claimedFlatsM2: number[];
  m2OnFloor: NonNullable<Signals["m2OnFloor"]>;
  reasons: string[];
  points: number;
}

const FLOOR_ORDER = (c: string) => (c === "EN" ? 0.3 : c === "PR" ? 0.6 : c === "AT" ? 90 : c === "SA" ? 91 : parseInt(c, 10) || 0);

/** Does the claimed floor exist, and do flats on it have the claimed size? Pure. */
export function analyseParcel(units: CadastreUnit[], f: ListingFacts, featureYear?: number): ParcelAnalysis {
  const usesRead = units.length > 0 && units.every((u) => u.use !== undefined);
  const flats = usesRead ? units.filter(isResidentialFlat) : units.filter((u) => !isBasementFloor(u.floor));
  const codes = flats.map((u) => floorCode(u.floor)).filter((c): c is string => !!c);
  const floors = [...new Set(codes)].sort((a, b) => FLOOR_ORDER(a) - FLOOR_ORDER(b));
  const numeric = floors.filter((c) => /^\d+$/.test(c)).map(Number);
  const topFloor = numeric.length ? Math.max(...numeric) + (floors.includes("AT") ? 1 : 0) + (floors.includes("SA") ? 1 : 0) : undefined;
  const years = flats.map((u) => u.yearBuilt).filter((y): y is number => !!y);
  const mode = years.length ? [...years].sort((a, b) => years.filter((y) => y === b).length - years.filter((y) => y === a).length || a - b)[0] : undefined;
  const claimed = floorCode(f.floor);
  const reasons: string[] = [];
  let points = 0;

  // Cadastre "sfc" is built area incl. a share of common elements: ≈ the listing's "built" m²; ≈ 1.1–1.4× useful m².
  // Both known -> built vs Cadastre directly (usable_m2 is for ICAEN); only usable known -> scale it.
  const built = builtArea(f);
  const basis = built ?? usableArea(f);
  const sizes = (code: string | undefined) =>
    code ? flats.filter((u) => floorCode(u.floor) === code).map((u) => u.areaM2).filter((x): x is number => !!x).sort((a, b) => a - b) : [];
  const fitOf = (m2: number[]) => {
    if (!basis || !m2.length) return { sig: "unknown" as const, n: 0 };
    const [fl, fh, cl, ch] = built ? [0.88, 1.12, 0.78, 1.25] : [1.08, 1.4, 1.0, 1.5];
    const r = m2.map((m) => m / basis);
    const fit = r.filter((x) => x >= fl && x <= fh).length;
    if (fit) return { sig: "fits" as const, n: fit };
    return r.some((x) => x >= cl && x <= ch) ? { sig: "close" as const, n: 0 } : { sig: "miss" as const, n: 0 };
  };
  const existsOf = (code: string | undefined): ParcelAnalysis["floorExists"] => {
    if (!code || !floors.length) return "unknown";
    if (floors.includes(code)) return "yes";
    return /^\d+$/.test(code) && topFloor !== undefined && Number(code) > topFloor ? "no" : "unknown";
  };
  // The floor parameter and the description may disagree: both are possible, the one the building supports better counts.
  const order_ = { fits: 4, close: 3, unknown: 2, miss: 1 };
  const exists_ = { yes: 3, unknown: 2, no: 1 };
  const options = [{ code: claimed, label: f.floor }, ...(f.altFloor ? [{ code: floorCode(f.altFloor), label: f.altFloor }] : [])]
    .map((o) => ({ ...o, exists: existsOf(o.code), m2: sizes(o.code), fit: fitOf(sizes(o.code)) }))
    .sort((a, b) => exists_[b.exists] - exists_[a.exists] || order_[b.fit.sig] - order_[a.fit.sig]);
  const best = options[0];
  const floorExists = best.exists;
  const claimedFlatsM2 = best.m2;
  const m2OnFloor: ParcelAnalysis["m2OnFloor"] = best.fit.sig;
  const fl = best.label;
  if (floorExists === "yes") { points += 5; reasons.push(`Cadastre: floor ${fl} exists (residential floors ${floors.join(", ")})`); }
  if (floorExists === "no") { points -= 15; reasons.push(`Cadastre: no floor ${fl} — top residential floor is ${topFloor}`); }
  const lbl = built ? "m² built" : "m² usable";
  if (m2OnFloor === "fits") { points += 10; reasons.push(`Cadastre: ${best.fit.n} of ${claimedFlatsM2.length} flats on floor ${fl} fit ${basis} ${lbl} (${claimedFlatsM2.join(", ")} m²)`); }
  else if (m2OnFloor === "close") { points += 4; reasons.push(`Cadastre: flats on floor ${fl} are close to ${basis} ${lbl} (${claimedFlatsM2.join(", ")} m²)`); }
  else if (m2OnFloor === "miss") points -= 6;
  return {
    year: mode ?? featureYear,
    residentialFlats: flats.length,
    excludedUnits: units.length - flats.length,
    usesRead, floors, topFloor, claimedFloor: claimed, floorExists, claimedFlatsM2, m2OnFloor, reasons, points,
  };
}

/** Cheap pre-filter on the bulk WFS data. Returns points for ordering, or `drop` with the reason. Pure. */
export function roughParcel(f: ListingFacts, p: ParcelFeature): { drop?: string; pts: number } {
  let pts = 0;
  if (f.yearBuilt && p.year) {
    const d = Math.abs(p.year - f.yearBuilt);
    if (d > 5) return { drop: `year ${p.year} vs ${f.yearBuilt}`, pts: -99 };
    pts += d === 0 ? 8 : 7 - d; // exact year is only a modest head start over 1–5 years off
  }
  const nums = [f.floor, f.altFloor].map((x) => floorCode(x) ?? "").filter((c) => /^\d+$/.test(c)).map(Number);
  const n = nums.length ? Math.min(...nums) : undefined;
  if (n !== undefined && n >= 2 && p.dwellings !== undefined && p.dwellings < n - 1)
    return { drop: `only ${p.dwellings} dwellings for floor ${n}`, pts: -99 };
  const hint = builtArea(f) ?? (usableArea(f) ? usableArea(f)! * 1.08 : undefined);
  if (hint && p.grossAreaM2 && p.dwellings) {
    const avg = p.grossAreaM2 / p.dwellings; // includes shops/garages/common areas, so only a loose hint
    if (avg >= hint * 0.6 && avg <= hint * 1.9) pts += 3;
  }
  return { pts };
}

const streetMatches = (street: string | undefined, f: ListingFacts) => {
  if (!f.street || !street) return true;
  const hay = deaccent(street).toUpperCase();
  return streetTokens(f.street).every((t) => hay.includes(t));
};

interface Cand {
  key: string;
  parcelRef?: string;
  b?: CandidateBuilding & { _all?: CandidateCert[] }; // ICAEN-backed
  feat?: ParcelFeature;
  rough: number;
  units?: CadastreUnit[];
  detailed?: boolean;
}

export interface SearchNarrowing {
  anchors: { name: string; type: string; radiusM: number; source: string }[];
  parcelsBefore: number;
  parcelsAfter: number;
  fallback: boolean;
  unresolved?: string[];
}

const cmpDist = (a?: number, b?: number) => (a ?? 1e9) - (b ?? 1e9);

/**
 * Examination priority tier by Cadastre build year vs the listing's year_built (lower = examined first):
 *  0 within ±5 years (listings often drift 2–5 years), 1 year unknown (or no year in the listing), 2 further away.
 * Exact vs near years are ordered inside tier 0 by the rough score. A parcel from a far decade whose certificate matches
 * kWh/m² still counts as 0 — ICAEN energy figures are near-unique.
 */
export function yearTier(f: ListingFacts, year?: number, energyHit = false): number {
  if (!f.yearBuilt || !year) return 1;
  return Math.abs(year - f.yearBuilt) <= 5 || energyHit ? 0 : 2;
}
const energyHitOf = (c: { b?: CandidateBuilding & { _all?: CandidateCert[] } }) => {
  const s = (c.b?._all ?? c.b?.matches)?.[0]?.signals;
  return s?.kwh === "exact" || s?.kwh === "close";
};
/** Position of a candidate: Cadastre footprint centre, else the ICAEN pin. */
const pos = (c: { feat?: ParcelFeature; b?: CandidateBuilding }) =>
  c.feat?.lat !== undefined && c.feat?.lon !== undefined ? { lat: +c.feat.lat.toFixed(6), lon: +c.feat.lon.toFixed(6) } : c.b?.lat !== undefined ? { lat: c.b.lat, lon: c.b.lon } : {};

const candYear = (c: { feat?: ParcelFeature; b?: CandidateBuilding & { _all?: CandidateCert[] } }) =>
  c.feat?.year ?? (c.b?._all ?? c.b?.matches)?.[0]?.cert.yearBuilt;

export async function findByRadius(f: ListingFacts, topBuildings: number, budget: Budget = new Budget(SUBREQUEST_CAP), reserve = 0) {
  const warnings: string[] = [];
  const lat = f.lat!;
  const lon = f.lon!;
  let radius = f.radiusM ?? DEFAULT_RADIUS_M;
  if (radius > MAX_RADIUS_M) { warnings.push(`radius_m capped at ${MAX_RADIUS_M} (asked ${radius}).`); radius = MAX_RADIUS_M; }
  if (radius < 10) radius = 10;
  if (lat < 40.4 || lat > 42.95 || lon < 0.1 || lon > 3.4) warnings.push("The pin is outside Catalonia — ICAEN certificates only exist there; Cadastre results may still be valid.");
  const budgetHit = (what: string) => warnings.push(`Subrequest budget (${budget.cap}) reached: ${what}`);

  // 0. Pin quality. Widening applies to a default radius only (an explicit radius_m is the caller's choice), when the
  //    caller opted in (widenSnappedPin) or the portal itself says the address is hidden.
  const meta = inspectMetadata(f.portalMetadata);
  const mayWiden = f.radiusM === undefined && (f.widenSnappedPin ?? meta.showAddress === false);
  const signals: PinSignals = { lat, lon, showAddress: meta.showAddress };
  if (f.widenSnappedPin || f.portalMetadata) Object.assign(signals, await centroidPoints({ lat, lon, street: f.street, neighborhood: meta.neighborhood }, budget));
  let pin: PinQuality = assessPin(signals, radius);
  if (mayWiden) radius = Math.max(radius, pin.effectiveRadiusM);

  // Keep the tourist-flat check affordable whatever the Cadastre does (released by the enrichment step).
  const municipality = f.municipality?.trim();
  if (nearBarcelona(lat, lon) && (!municipality || /^barcelona$/i.test(municipality)))
    budget.hold(Math.max(0, Math.min(HUT_HOLD, budget.remaining - 6)));

  // 1. ICAEN certificates in the circle
  let certs: Awaited<ReturnType<typeof certsInRadius>>["certs"] = [];
  const loadCerts = async () => {
    try {
      const r = await certsInRadius(lat, lon, radius, { extraWhere: f.street ? buildWhere(f) : undefined, budget });
      certs = r.certs;
      if (r.truncated) icaenPartial = true;
      if (r.truncated) warnings.push("ICAEN returned the maximum number of rows for this circle — shrink radius_m for complete coverage.");
    } catch (e) {
      icaenPartial = true;
      if (e instanceof BudgetExceededError) budgetHit("ICAEN lookup skipped.");
      else warnings.push(`ICAEN radius lookup failed: ${(e as Error).message}`);
    }
  };

  // 2a. Cadastre parcels in the circle (bulk WFS tiles, in parallel)
  const feats = new Map<string, ParcelFeature>();
  let mapPartial = false; // a map tile was skipped or failed
  let icaenPartial = false;
  const loadParcels = async () => {
    mapPartial = false;
    const addAll = (ps: ParcelFeature[]) => { for (const p of ps) feats.set(p.parcelRef, p); };
    // All tiles of one circle share one edge-cache entry (1 read + 1 write instead of 2 per tile).
    const setKey = `wfsbu-set:${lat.toFixed(5)},${lon.toFixed(5)},${radius}`;
    const stored = await bundleGet<ParcelFeature[]>(setKey, budget);
    if (stored) return addAll(stored);
    const tiles = tileBBox(bboxAround(lat, lon, radius), radius <= 150 ? 1 : 2, { lat, lon, radiusM: radius });
    const planned = Math.max(0, Math.min(tiles.length, budget.remaining - RESERVE - 1));
    if (planned < tiles.length) budgetHit(`only ${planned} of ${tiles.length} Cadastre map tiles requested — parcel coverage is partial.`);
    if (planned < tiles.length) mapPartial = true;
    const got: ParcelFeature[] = [];
    let todo = tiles.slice(0, planned).map((t, i) => ({ t, i }));
    // Second round for tiles that failed: without the map there is nothing to examine.
    for (let round = 0; round < 2 && todo.length; round++) {
      if (round && budget.remaining <= RESERVE + 4) break;
      const settled = await Promise.allSettled(todo.map(({ t }) => fetchBuildings(t, budget, { edge: false })));
      const failed: typeof todo = [];
      settled.forEach((s, k) => {
        if (s.status === "fulfilled") got.push(...s.value);
        else failed.push(todo[k]);
      });
      if (round === 1 || budget.remaining <= RESERVE + 4)
        settled.forEach((s, k) => {
          if (s.status !== "rejected") return;
          if (s.reason instanceof BudgetExceededError) budgetHit(`Cadastre map tile ${todo[k].i + 1}/${tiles.length} skipped.`);
          else warnings.push(`Cadastre parcel tile ${todo[k].i + 1}/${tiles.length} failed: ${(s.reason as Error).message} — coverage is partial.`);
        });
      todo = failed;
    }
    if (todo.length) mapPartial = true;
    addAll(got);
    if (!mapPartial) await bundlePut(setKey, got, budget);
  };
  await loadCerts();
  await loadParcels();

  // Façade check needs the footprints: a pin in the middle of a street is re-searched once with a wider circle.
  pin = assessPin({ ...signals, buildings: [...feats.values()].flatMap((p) => (p.envelope ? [p.envelope] : [])) }, f.radiusM ?? DEFAULT_RADIUS_M);
  if (mayWiden && pin.effectiveRadiusM > radius) {
    radius = pin.effectiveRadiusM;
    await loadCerts();
    await loadParcels();
  }
  pin = { ...pin, effectiveRadiusM: radius };
  if (pin.snappedLikely) warnings.push(`The map pin looks ${pin.quality.replace("_", " ")} (${pin.reasons.join("; ")}).${mayWiden ? ` Searched ${radius} m.` : " Consider radius_m=300."}`);

  // Energy figures no certificate in town has would only penalise every certificate here: drop them before scoring.
  const checked = await ignoreUnmatchedEnergy(f, certs, budget, warnings);
  f = checked.facts;

  // Parcels whose every certificate is excluded / outside number_from..number_to are out for good.
  const byParcel = new Map<string, { allowed: boolean }>();
  for (const c of certs) {
    const k = c.cadastralRef?.slice(0, 14);
    if (!k) continue;
    const ok = numberAllowed(houseNumber(c), f);
    byParcel.set(k, { allowed: (byParcel.get(k)?.allowed ?? false) || ok });
  }
  const dead = new Set([...byParcel].filter(([, v]) => !v.allowed).map(([k]) => k));

  const cands = new Map<string, Cand>();
  for (const b of rank(certs, f, 100000) as (CandidateBuilding & { _all?: CandidateCert[] })[]) {
    const key = b.parcelRef ?? `#${b.address ?? b.number}`;
    cands.set(key, { key, parcelRef: b.parcelRef, b, rough: b.bestScore });
  }

  // 2b. Filter the parcels
  let parcelsInRadius = 0;
  let roughDropped = 0;
  // Inside the radius = the reported distanceM (footprint centre; certificate point without a footprint) is <= radius.
  const outsideRadius: { parcelRef: string; address?: string; distanceM: number; nearestPointM: number }[] = [];
  for (const p of [...feats.values()].sort((a, b) => a.parcelRef.localeCompare(b.parcelRef))) {
    if (!p.envelope || p.lat === undefined || p.lon === undefined) continue;
    p.distanceM = Math.round(distanceM(lat, lon, p.lat, p.lon));
    if (p.distanceM > radius) {
      const nearest = Math.round(distToBBox(lat, lon, p.envelope));
      const have = cands.get(p.parcelRef);
      if (have || (nearest <= radius && (!p.use || p.use.startsWith("1_"))))
        outsideRadius.push({ parcelRef: p.parcelRef, ...(have?.b?.address ? { address: have.b.address } : {}), distanceM: p.distanceM, nearestPointM: nearest });
      cands.delete(p.parcelRef);
      continue;
    }
    if (p.use && !p.use.startsWith("1_")) continue; // flats only: skip industrial / office / retail / public-service parcels
    parcelsInRadius++;
    if (dead.has(p.parcelRef)) continue;
    const have = cands.get(p.parcelRef);
    const rp = roughParcel(f, p);
    if (have) { have.feat = p; have.rough += Math.max(0, rp.pts); continue; }
    if (rp.drop) { roughDropped++; continue; }
    cands.set(p.parcelRef, { key: p.parcelRef, parcelRef: p.parcelRef, feat: p, rough: rp.pts });
  }

  // Pagination: parcels earlier calls already examined leave the list before the request cap is applied.
  const excludeRefs = f.excludeRefs ?? [];
  let excluded = 0;
  for (const ref of excludeRefs) {
    const c = cands.get(ref);
    if (c && !dead.has(ref)) excluded++;
    cands.delete(ref);
  }

  // 3. Per-parcel detail for the shortlist
  const withRef = [...cands.values()].filter((c) => c.parcelRef);
  const tier = (c: Cand) => yearTier(f, candYear(c), energyHitOf(c));
  // year proximity first (so Consulta_DNPRC subrequests are not spent on other decades), then rough score, then distance
  const order = (a: Cand, b: Cand) => tier(a) - tier(b) || b.rough - a.rough || cmpDist(a.feat?.distanceM ?? a.b?.distanceM, b.feat?.distanceM ?? b.b?.distanceM) || a.key.localeCompare(b.key);
  // Unit lists this pin has already been answered (this isolate, or another one via the edge cache) are free: examine those,
  // then spend the budget on new parcels in priority order — so a repeat call reaches parcels the first one could not.
  const setKey = `dnprc-set:${lat.toFixed(4)},${lon.toFixed(4)}`;
  type Lists = Record<string, Awaited<ReturnType<typeof queryRef>>>;
  const stored = (await bundleGet<Lists>(setKey, budget)) ?? {};
  for (const [ref, v] of Object.entries(stored)) if (!peek(unitListKey(ref))) seed(unitListKey(ref), v);
  const known = withRef.filter((c) => peek(unitListKey(c.parcelRef!))).sort(order).slice(0, MAX_EXAMINED);
  let fresh = withRef.filter((c) => !peek(unitListKey(c.parcelRef!)));
  // Places the description names shrink the circle before any unit list is requested.
  let searchNarrowing: SearchNarrowing | undefined;
  if (f.description?.trim() || f.poiConstraints?.length) {
    const capacity = Math.min(MAX_PARCEL_DETAIL, Math.max(0, budget.remaining - RESERVE));
    // geocoder requests are only worth it when not every parcel can be inspected anyway
    const { anchors, unresolved } = await resolveAnchors(f, certs, { lat, lon }, budget, { online: fresh.length > capacity, keepFree: RESERVE + 1 });
    if (anchors.length && withRef.length) {
      const inside = (c: Cand) => { const p = pos(c) as { lat?: number; lon?: number }; return withinAnchors(anchors, p.lat, p.lon); };
      const hits = withRef.filter(inside).length;
      const fallback = hits === 0;
      if (!fallback) fresh = fresh.filter(inside); // unit lists already cached are free: those stay
      searchNarrowing = {
        anchors: anchors.map((a) => ({ name: a.name, type: a.type, radiusM: a.radiusM, source: a.source })),
        parcelsBefore: withRef.length,
        parcelsAfter: fallback ? withRef.length : hits,
        fallback,
        ...(unresolved.length ? { unresolved } : {}),
      };
      const names = anchors.map((a) => `${a.name} (≤ ${a.radiusM} m)`).join(", ");
      warnings.push(fallback
        ? `Description clues (${names}) match none of the ${withRef.length} candidate parcels — ignored for narrowing, the whole circle was searched.`
        : `Description clues (${names}) narrowed the parcels to inspect from ${withRef.length} to ${hits}; a follow-up call with exclude_refs = pagination.nextExcludeRefs reaches the others.`);
    }
  }
  // Core examination comes first: only RESERVE (retries / per-unit fallback) and HUT_HOLD (tourist flats) are kept.
  const K = Math.max(0, Math.min(MAX_PARCEL_DETAIL, MAX_EXAMINED - known.length, budget.remaining - RESERVE));
  // Strictly tier by tier (within ±5 years, unknown, far). Within a tier, ICAEN-backed and parcel-only candidates share the slots.
  const picked: Cand[] = [];
  for (let t = 0; t <= 2 && picked.length < K; t++) {
    const inTier = fresh.filter((c) => tier(c) === t).sort(order);
    const icaen = inTier.filter((c) => c.b);
    const parcel = inTier.filter((c) => !c.b);
    const half = Math.ceil((K - picked.length) / 2);
    picked.push(...[...icaen.slice(0, half), ...parcel, ...icaen.slice(half)].slice(0, K - picked.length));
  }
  // exact-year parcels are requested first, so they survive if retries eat into the budget
  const notExact = (c: Cand) => (f.yearBuilt && candYear(c) === f.yearBuilt ? 0 : 1);
  picked.sort((a, b) => tier(a) - tier(b) || notExact(a) - notExact(b));
  const shortlist = [...known, ...picked];

  const failed = new Map<Cand, string>();
  const skipped: string[] = [];
  const examine = async (c: Cand) => {
    try {
      const base = await queryRef(c.parcelRef!, budget);
      c.units = base.units.length ? base.units : base.list;
      c.detailed = true;
      failed.delete(c);
    } catch (e) {
      if (!(e instanceof BudgetExceededError)) failed.set(c, (e as Error).message);
      else if (!failed.has(c)) skipped.push(c.parcelRef!);
    }
  };
  await mapLimit(shortlist, CADASTRE_CONCURRENCY, examine);
  // One more pass over the failures, later in time, if budget is left (helps short upstream hiccups, not a sustained outage).
  if (failed.size && budget.remaining > RESERVE) await mapLimit([...failed.keys()].slice(0, budget.remaining - RESERVE), CADASTRE_CONCURRENCY, examine);
  for (const [c, msg] of failed) warnings.push(`Cadastre unit list for ${c.parcelRef} failed: ${msg}`);
  if (skipped.length) budgetHit(`Cadastre unit list for ${skipped.join(", ")} skipped.`);
  if (picked.some((c) => c.detailed)) {
    const lists: Lists = { ...stored };
    for (const c of shortlist) {
      const v = c.detailed ? peek<Lists[string]>(unitListKey(c.parcelRef!)) : undefined;
      if (v) lists[c.parcelRef!] = v;
    }
    await bundlePut(setKey, lists, budget);
  }
  // Rare fallback: the list lacked use/area -> read a capped number of units for the top candidates only.
  const needDetail = shortlist.filter((c) => c.units?.length && !c.units.every((u) => u.use !== undefined)).sort(order).slice(0, DETAIL_TOP);
  for (const c of needDetail) {
    if (budget.remaining <= RESERVE) { budgetHit("per-unit Cadastre detail skipped."); break; }
    try {
      const max = Math.min(UNITS_PER_FALLBACK, budget.remaining - RESERVE);
      const cb = await buildingFromRef(c.parcelRef!, { detail: true, maxUnits: max, claimedFloor: f.floor, budget });
      if (cb.unitList?.length) c.units = cb.unitList;
    } catch (e) {
      if (e instanceof BudgetExceededError) { budgetHit("per-unit Cadastre detail cut short."); break; }
      warnings.push(`Per-unit Cadastre detail for ${c.parcelRef} failed: ${(e as Error).message}`);
    }
  }

  // 4. Score
  const out: CandidateBuilding[] = [];
  for (const c of cands.values()) {
    if (c.parcelRef && dead.has(c.parcelRef)) continue;
    const units = c.units ?? [];
    // house number(s) + street check from the Cadastre list (parcel-only candidates)
    let number = c.b?.number ?? "?";
    let address = c.b?.address;
    if (!c.b && units.length) {
      const onStreet = units.filter((u) => streetMatches(u.street ?? u.address, f));
      if (f.street && !onStreet.length) continue; // other street: not what the listing says
      const portals = [...new Set((onStreet.length ? onStreet : units).map((u) => u.portal).filter((p): p is string => !!p))].sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
      const allowed = portals.filter((p) => numberAllowed(p, f));
      if (portals.length && !allowed.length) continue; // every portal of this parcel is excluded / out of range
      number = allowed[0] ?? "?";
      const u0 = (onStreet.length ? onStreet : units)[0];
      address = u0?.street && number !== "?" ? `${u0.street} ${number}` : u0?.street;
    }
    const an = units.length ? analyseParcel(units, f, c.feat?.year) : undefined;
    const cadYear = an?.year ?? c.feat?.year;
    const reasons: string[] = [];
    const parcelSig: Signals = { floorExists: an?.floorExists, m2OnFloor: an?.m2OnFloor };
    let score: number;
    let matches: CandidateCert[] = [];
    let certSignals: Signals | undefined;
    const yearFlags: string[] = [];
    if (c.b) {
      const all = (c.b._all ?? c.b.matches).map((m) => ({ ...m, ...scoreCert(m.cert, f, cadYear) }));
      all.sort((p, q) => q.score - p.score || (p.cert.id ?? "").localeCompare(q.cert.id ?? ""));
      for (const m of all) if (cadYear && m.cert.yearBuilt && Math.abs(m.cert.yearBuilt - cadYear) > 3) yearFlags.push(`ICAEN says ${m.cert.yearBuilt}, Cadastre says ${cadYear}`);
      matches = all.slice(0, 3);
      certSignals = all[0]?.signals;
      score = (all[0]?.score ?? 0) + (an?.points ?? 0);
      reasons.push(...(all[0]?.reasons ?? []));
    } else {
      const yp = yearPoints(f.yearBuilt, cadYear, "Cadastre year");
      parcelSig.year = yp.sig;
      score = yp.pts + (an?.points ?? 0);
      reasons.push(...yp.reasons);
    }
    if (an) reasons.push(...an.reasons);
    const exactStructure = !!f.yearBuilt && cadYear === f.yearBuilt && an?.floorExists === "yes" && an.m2OnFloor === "fits";
    if (exactStructure) {
      // If no certificate here can be the listing's flat (right floor AND not a clearly different size), the building is simply
      // uncertified for that flat: other flats' floor and letter say nothing against it.
      const all = c.b ? c.b._all ?? c.b.matches : [];
      const otherFlatsOnly = all.length > 0 && certSignals?.kwh !== "exact" && certSignals?.co2 !== "exact" &&
        !all.map((m) => scoreCert(m.cert, f, cadYear).signals).some((s) => (s.floor === "match" || s.floor === "near") && s.area !== "miss");
      if (otherFlatsOnly) {
        const unit = { ...f, floor: undefined, energyLetter: undefined };
        const top = all.map((m) => scoreCert(m.cert, unit, cadYear)).sort((p, q) => q.score - p.score)[0];
        score = top.score + an!.points;
        certSignals = top.signals;
        reasons.length = 0;
        reasons.push(...top.reasons, ...an!.reasons, "the certificate(s) here are for other flats: their floor / letter differences are not counted");
      }
      score += EXACT_STRUCTURE_BONUS;
      reasons.push(`exact year ${cadYear} + floor ${f.floor} + flat size all match in the Cadastre`);
    }
    const conf = confidenceFor(certSignals, parcelSig, f);
    const d = c.feat?.distanceM ?? c.b?.distanceM;
    const ref = c.parcelRef;
    out.push({
      number,
      address,
      parcelRef: ref,
      postalCode: c.b?.postalCode,
      bestScore: score,
      score,
      confidence: conf.confidence,
      confidenceWhy: conf.why,
      reasons: [...new Set(reasons)],
      signals: { ...(certSignals ?? {}), ...parcelSig },
      ...(matches[0] ? { energyDeviation: energyDeviation(matches[0].cert, f) } : {}),
      ...pos(c),
      ...(d !== undefined ? { distanceM: d } : {}),
      source: c.b ? (an || c.feat ? "icaen+cadastre" : "icaen") : "cadastre",
      facadePhoto: ref ? facadePhotoUrl(ref) : undefined,
      cadastreLink: ref ? sedeUrl(ref) : undefined,
      cadastreAddresses: cadastreAddressesOf(units),
      icaenAddresses: mergeAddresses((c.b?._all ?? c.b?.matches ?? []).map((m) => m.cert.address)),
      cadastre: ref
        ? {
            year: cadYear,
            dwellings: c.feat?.dwellings,
            buildingUnits: c.feat?.buildingUnits,
            residentialFlats: an?.residentialFlats,
            nonFlatUnitsExcluded: an?.excludedUnits,
            residentialFloors: an?.floors,
            claimedFloorExists: an?.floorExists,
            claimedFloorFlatsM2: an?.claimedFlatsM2,
            examined: !!c.detailed,
          }
        : undefined,
      ...(yearFlags.length ? { yearFlags: [...new Set(yearFlags)].slice(0, 3) } : {}),
      matches,
    });
  }
  applyRarity(out, computeRarity(certs, { ...f, radiusM: radius }, rarityScope({ ...f, radiusM: radius }, "radius")));
  out.sort((a, b) => b.bestScore - a.bestScore || (a.energyDeviation ?? 0) - (b.energyDeviation ?? 0) || cmpDist(a.distanceM, b.distanceM) || (a.parcelRef ?? a.number).localeCompare(b.parcelRef ?? b.number));
  const examinedRefs = shortlist.filter((c) => c.detailed).map((c) => c.parcelRef!.slice(0, 14));
  const examined = examinedRefs.length;
  const unexamined = withRef.length - examined;
  const icaenOnly = withRef.filter((c) => !c.feat).length;
  const coverage = {
    totalInRadius: mapPartial ? null : parcelsInRadius, // null = unknown: the Cadastre map was not (fully) loaded
    filtered: withRef.length, // parcels still possible after the year / dwellings / exclusion pre-filter
    examined,
    unexamined,
    partial: unexamined > 0 || mapPartial || icaenPartial,
    excluded, // skipped because of exclude_refs (not part of filtered)
    remaining: unexamined,
    complete: !(unexamined > 0 || mapPartial || icaenPartial), // nothing left unexamined among filtered, all sources loaded
    ...(mapPartial ? { status: parcelsInRadius ? ("partial" as const) : ("failed" as const), totalInRadiusAtLeast: parcelsInRadius } : {}),
    ...(roughDropped ? { droppedByPrefilter: roughDropped } : {}),
    ...(icaenOnly ? { icaenOnlyParcels: icaenOnly } : {}),
    ...(failed.size ? { failed: [...failed.keys()].map((c) => c.parcelRef!) } : {}),
    ...(skipped.length ? { skippedForBudget: skipped.length } : {}),
  };
  if (mapPartial)
    warnings.push(`Parcel coverage is UNKNOWN: the Cadastre parcel map ${parcelsInRadius ? "loaded only partly" : "could not be loaded"}, so totalInRadius is null. Candidates come from ${parcelsInRadius ? "the loaded tiles and " : ""}ICAEN certificates only — run the search again.`);
  if (unexamined > 0)
    warnings.push(`Partial coverage: examined ${examined} of ${withRef.length} filtered parcels — ${unexamined} further parcels in range were not examined individually (subrequest budget or failed lookups); the right building may be among them. Call again with exclude_refs = pagination.nextExcludeRefs to examine the next batch, or tighten radius_m or add street/number_from/number_to to focus.`);
  if (budget.refused) warnings.push(`${budget.refused} request(s) were refused by the subrequest budget; results degrade gracefully but may be incomplete.`);

  return {
    query: f,
    ...(checked.ignoredEnergy ? { ignoredEnergy: checked.ignoredEnergy } : {}),
    mode: f.street ? ("street+radius" as const) : ("radius" as const),
    pin: { lat, lon },
    radiusM: radius,
    pinQuality: pin,
    certificatesInRadius: certs.length,
    parcelsInRadius: mapPartial ? null : parcelsInRadius,
    parcelsRoughFiltered: roughDropped,
    parcelsRoughFilteredMeaning: "Number of parcels REMOVED by the pre-filter (build year, dwellings) before any per-parcel check. coverage.filtered is the number that REMAINED.",
    coverageMeaning: "coverage: totalInRadius = residential parcels of the Cadastre map inside the radius (null if unknown); filtered = still possible after the pre-filter and exclusions, plus icaenOnlyParcels (certificates with no residential footprint); examined + unexamined (= remaining) = filtered; excluded = parcels skipped through exclude_refs; failed = unit list errored after retries.",
    radiusRule: `A building is in range when its distanceM (footprint centre, else certificate point) is <= ${radius} m.`,
    ...(outsideRadius.length ? { outsideRadius: outsideRadius.sort((a, b) => a.distanceM - b.distanceM).slice(0, 10) } : {}),
    parcelsExamined: examined,
    coverage,
    pagination: {
      examinedRefs,
      excludedRefsCount: excluded,
      nextExcludeRefs: [...new Set([...excludeRefs, ...examinedRefs])],
      remaining: unexamined,
      hasMore: unexamined > 0,
    },
    ...(searchNarrowing ? { searchNarrowing } : {}),
    candidates: out.slice(0, topBuildings),
    warnings,
    subrequestsUsed: budget.used,
    subrequestBudget: budget.cap,
    note:
      "Candidates merge ICAEN certificates and Cadastre parcels (deduped by 14-char parcel ref). confidence: high = kWh/m² AND CO₂ " +
      "match one certificate exactly (or are matched by only one building in the circle), or exact kWh + area + floor without CO₂; medium = a ±2% " +
      "near-match, one energy figure + another fact, or Cadastre year + floor + flat size all fit; low = weaker. distanceM is from your pin to the Cadastre building (ICAEN pin when no Cadastre footprint). " +
      "Confirm visually with facadePhoto. Cadastre floor counts come from the unit list; parking/storage/basement units are ignored.",
  };
}
