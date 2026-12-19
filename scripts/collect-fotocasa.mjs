// Collects Barcelona sale listings from Fotocasa whose exact address is visible, verifies each building against the
// Cadastre and writes benchmark cases (same shape as fixtures/idealista.cases.json).
//
//   npm run build
//   node scripts/collect-fotocasa.mjs [--target 120] [--limit N] [--out fixtures/fotocasa.cases.json]
//        [--split] [--summary fixtures/fotocasa.SUMMARY.md] [--cache /tmp/fotocasa-collect-cache.json]
//
// Relative paths given on the command line are resolved against the current directory, the defaults against the repo root.
// Fotocasa is read one request at a time, 1–1.5 s apart, and the run stops if it starts refusing. Search pages are cached
// for 24 h, detail pages and verification results for good, so a rerun is fast and polite.
import { readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { resolve, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = fileURLToPath(new URL("..", import.meta.url));
const load = (p) => import(new URL(`../dist/${p}`, import.meta.url));
const [{ initNodeData }, { geocode }, cadastre, { fetchAddresses, resolvePortal }, { bboxAround, distanceM }, { streetTokens, deaccent, floorCode }, { splitCases }] =
  await Promise.all(["nodeData.js", "geocode.js", "cadastre.js", "cadastreAddress.js", "geo.js", "findListing.js", "scripts/split.js"].map(load));

const { values: args } = parseArgs({
  options: {
    target: { type: "string", default: "120" },
    limit: { type: "string" },
    out: { type: "string" },
    split: { type: "boolean", default: false },
    summary: { type: "string" },
    cache: { type: "string", default: "/tmp/fotocasa-collect-cache.json" },
  },
});
const positiveInt = (name, v) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`--${name} must be a positive integer, got "${v}"`);
  return n;
};
const TARGET = Math.min(positiveInt("target", args.target), args.limit ? positiveInt("limit", args.limit) : Infinity);
const OUT = args.out ? resolve(args.out) : join(root, "fixtures/fotocasa.cases.json");
const SUMMARY = args.summary ? resolve(args.summary) : join(root, "fixtures/fotocasa.SUMMARY.md");
const CACHE = resolve(args.cache);
process.chdir(root); // initNodeData looks for public-data/ in the working directory
initNodeData();

const SITE = "https://www.fotocasa.es";
const SEARCH = "https://web.gw.fotocasa.es/v2/propertysearch/search";
const HEADERS = {
  "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Accept-Language": "es-ES,es;q=0.9",
  Referer: `${SITE}/`,
};
const DISTRICTS = [
  ["Ciutat Vella", 1152], ["Eixample", 1151], ["Gràcia", 1150], ["Horta - Guinardó", 1149], ["Les Corts", 1148],
  ["Nou Barris", 1147], ["Sant Andreu", 1146], ["Sant Martí", 1145], ["Sants - Montjuïc", 1144], ["Sarrià - Sant Gervasi", 1143],
];
const MAX_PIN_DISTANCE_M = 350;
const RADIUS_M = 180;
const SEARCH_TTL_MS = 24 * 3600 * 1000;
const MAX_PAGES = 120; // per district and construction type

// ---------- cache ----------
const CACHE_VERSION = 1;
let cache = { version: CACHE_VERSION, search: {}, details: {}, verify: {} };
try {
  const saved = JSON.parse(readFileSync(CACHE, "utf8"));
  if (saved.version === CACHE_VERSION) cache = saved;
} catch (e) {
  if (e.code !== "ENOENT") console.warn(`Ignoring unreadable cache ${CACHE}: ${e.message}`);
}
function writeAtomic(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, text);
  renameSync(`${path}.tmp`, path);
}
const saveCache = () => writeAtomic(CACHE, JSON.stringify(cache));

// ---------- Fotocasa ----------
class BlockedError extends Error {}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let lastRequest = 0;
async function politeGet(url, headers) {
  for (let attempt = 0; ; attempt++) {
    await sleep(Math.max(0, lastRequest + 1000 + Math.random() * 500 - Date.now()));
    let status, body, error;
    try {
      const res = await fetch(url, { headers: { ...HEADERS, ...headers }, signal: AbortSignal.timeout(30000) });
      status = res.status;
      body = await res.text();
    } catch (e) {
      error = e;
    }
    lastRequest = Date.now();
    if (status === 200) return body;
    if (status === 403) throw new BlockedError(`HTTP 403 from ${new URL(url).host}`);
    const transient = error || status === 429 || status >= 500;
    if (!transient || attempt >= 2) {
      if (status === 429) throw new BlockedError(`HTTP 429 from ${new URL(url).host}`);
      throw new Error(error ? error.message : `HTTP ${status}`);
    }
    await sleep(5000 * 2 ** attempt);
  }
}

const funnel = { searchPages: 0, listingsSeen: 0, withNumber: 0, detailsRead: 0, verified: 0 };

async function searchPage(locationId, isNew, page) {
  const key = `${locationId}|${isNew}|${page}`;
  let hit = cache.search[key];
  if (!hit || Date.now() - hit.at > SEARCH_TTL_MS) {
    const url = `${SEARCH}?combinedLocationIds=724,9,8,232,376,8019,0,${locationId},0&culture=es-ES&isMap=false&isNewConstruction=${isNew}&pageNumber=${page}&platformId=1&sortOrderDesc=true&sortType=scoring&transactionTypeId=1&propertyTypeId=2`;
    const json = JSON.parse(await politeGet(url, { Accept: "application/json", Origin: SITE }));
    const data = json.data ?? json;
    if (!Array.isArray(data.realEstates)) throw new Error("search response has no realEstates array");
    const items = [...data.realEstates, ...(data.promotionClassifieds ?? [])].map((x) => ({
      id: String(x.id),
      path: x.detail?.es ?? x.detail?.["es-ES"],
      ubication: x.address?.ubication ?? "",
      accuracy: x.address?.coordinates?.accuracy,
      lat: x.address?.coordinates?.latitude,
      lon: x.address?.coordinates?.longitude,
      isNew: !!x.isNew,
    }));
    hit = cache.search[key] = { at: Date.now(), items, organic: data.realEstates.length };
    saveCache();
  }
  funnel.searchPages++;
  return hit;
}

/** "Carrer de Muntaner, 191, Barri" -> { street, number }; null without one clear house number. */
function parseUbication(ubication) {
  const parts = ubication.split(",").map((s) => s.trim()).filter(Boolean);
  if (parts.length < 2) return null;
  let [street, number] = parts;
  if (!/^\d/.test(number ?? "")) {
    const m = /^(.*?\D)\s+(\d{1,4}\s?[A-Za-z]?)$/.exec(street); // number written without a comma
    if (!m) return null;
    [, street, number] = m;
  }
  if (!/^\d{1,4}\s?[A-Za-z]?$/.test(number) || Number.parseInt(number, 10) === 0) return null; // ranges, "s/n", 0
  return { street: street.replace(/^(\p{L}+)\s+\1\b/iu, "$1"), number: number.replace(/\s/g, "").toUpperCase() };
}

function extractDetail(html) {
  for (const [, body] of html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)) {
    if (!body.includes("realEstateAdDetailEntityV2")) continue;
    let json;
    try { json = JSON.parse(body); } catch { continue; }
    const ad = json.realEstateAdDetailEntityV2, re = json.realEstate;
    if (!ad?.address || !re) continue;
    const list = Object.fromEntries((re.featuresList ?? []).map((f) => [f.label, f.value]));
    const elevator = list.elevator ?? ad.features?.find((f) => f.type === "ELEVATOR")?.value;
    const a = ad.address;
    return {
      street: a.street?.name ?? "",
      number: a.street?.number == null ? "" : String(a.street.number).replace(/\s/g, "").toUpperCase(),
      isExact: a.isExact,
      visibilityMode: a.visibilityMode,
      zipCode: a.zipCode ?? re.address?.zipCode,
      municipality: (re.address?.municipality ?? "").trim(),
      neighbourhood: a.neighborhood ?? re.address?.neighborhood,
      pinLat: a.coordinates?.lat,
      pinLon: a.coordinates?.lng,
      energy: ad.energyCertificate ?? {},
      areaM2: re.features?.surface,
      usableM2: Number.parseFloat(list.usableSurface) || undefined,
      rooms: re.features?.rooms,
      bathrooms: re.features?.bathrooms,
      floor: list.floor,
      hasElevator: /^(yes|sí|si)$/i.test(elevator ?? "") ? true : /^no$/i.test(elevator ?? "") ? false : (re.extras ?? []).includes("Ascensor") || undefined,
      priceEur: re.price,
      isNewConstruction: !!(re.isNewConstruction || re.isNew),
      buildingSubtype: re.buildingSubtype,
      description: re.descriptions?.["es-ES"] ?? ad.description ?? "",
      photoUrls: (re.multimedia ?? []).filter((m) => m.type === "image").slice(0, 8).map((m) => m.src),
    };
  }
  return null;
}

async function detailOf(item) {
  if (!cache.details[item.id]) {
    const d = extractDetail(await politeGet(SITE + item.path, { Accept: "text/html" }));
    if (!d) throw new Error("detail page has no listing JSON");
    cache.details[item.id] = d;
    saveCache();
  }
  funnel.detailsRead++;
  return cache.details[item.id];
}

// ---------- ground truth ----------
class Drop extends Error {
  constructor(reason, info = "") {
    super(reason);
    this.info = info;
  }
}

function editDistance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(next[j - 1] + 1, row[j] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}
const nameTokens = (street) => {
  const toks = streetTokens(street);
  const core = toks.filter((t) => t !== "GRAN" && t !== "VIA"); // the Cadastre files "Gran Via de X" as GV X
  return core.length ? core : toks;
};
/** Same street, allowing Spanish vs Catalan spelling (Provenza / Provença, Córcega / Còrsega). */
function sameStreet(listing, official) {
  const a = nameTokens(listing), b = nameTokens(official);
  const matched = a.filter((x) => b.some((y) => editDistance(x, y) <= Math.floor(Math.max(x.length, y.length) * 0.3)));
  return a.length > 0 && matched.length * 2 >= a.length;
}

/**
 * Street + number -> parcel through the Cadastre's address points around `near`. A number that only exists with a letter
 * ("751B", "751E") on several parcels is ambiguous. Returns null when the Cadastre has no such point there.
 */
async function parcelByAddressPoint(near, street, number, radiusM) {
  const points = await fetchAddresses(bboxAround(near.lat, near.lon, radiusM));
  const exact = points.filter((p) => p.portal === number);
  const pool = exact.length ? exact : points;
  const hit = resolvePortal(pool, nameTokens(street), number, near);
  if (!hit) return null;
  if (!exact.length && new Set(pool.filter((p) => resolvePortal([p], nameTokens(street), number)).map((p) => p.parcelRef)).size > 1)
    throw new Drop("number exists only as lettered portals on several parcels");
  return hit.parcelRef;
}

/** The geocoder's parcel for street + number; `pin` is where to look in the Cadastre when the geocoder lacks the number. */
async function locate(street, number, pin) {
  const geo = await geocode(`${street} ${number}, Barcelona`);
  if (!geo) throw new Drop("geocoder found no match");
  if (geo.municipality !== "Barcelona") throw new Drop("resolved outside Barcelona", geo.label);
  const label = /^(.*?)\s+(\d+)\s?[A-Za-z]?(?:\s?[-–]\s?(\d+)\s?[A-Za-z]?)?\s*,/.exec(geo.label);
  const catalanStreet = label?.[1].trim();
  if (!catalanStreet || !sameStreet(street, catalanStreet)) throw new Drop("geocoder returned another street", geo.label);
  const want = Number.parseInt(number, 10);
  if (Number(label[2]) !== want && Number(label[3]) !== want) {
    // the geocoder snapped to a neighbour: only an address point carrying this very number is accepted
    const parcelRef = await parcelByAddressPoint(pin, catalanStreet, number, MAX_PIN_DISTANCE_M);
    if (!parcelRef) throw new Drop("geocoder returned another house number", geo.label);
    return { parcelRef, catalanStreet, via: "address-point" };
  }
  const parcelRef = await parcelByAddressPoint(geo, catalanStreet, number, 100);
  if (parcelRef) return { parcelRef, catalanStreet, via: "address-point" };
  const { ref } = await cadastre.parcelFromCoords(geo.lat, geo.lon);
  if (!ref) throw new Drop("no Cadastre parcel for the address");
  return { parcelRef: ref, catalanStreet, via: "coordinates" };
}

async function verify(street, number, pin) {
  const key = `v2|${street}|${number}|${pin.lat.toFixed(4)},${pin.lon.toFixed(4)}`;
  let v = cache.verify[key];
  if (!v) {
    try {
      const { parcelRef, catalanStreet, via } = await locate(street, number, pin);
      const at = await cadastre.coordsFromRef(parcelRef);
      if (at.lat === undefined) throw new Error(`Cadastre returned no coordinates for ${parcelRef}`);
      if (!/\bBARCELONA \(BARCELONA\)/.test(at.address ?? "")) throw new Drop("parcel is not in Barcelona", at.address);
      if (via === "coordinates") {
        const numbers = (at.address.match(/\s\d+/g) ?? []).map(Number);
        if (!numbers.includes(Number.parseInt(number, 10))) throw new Drop("Cadastre parcel has another house number", at.address);
        if (!sameStreet(catalanStreet, at.address.replace(/^\S+\s+/, "").replace(/\s\d.*$/, ""))) throw new Drop("Cadastre parcel is on another street", at.address);
      }
      const building = await cadastre.buildingFromRef(parcelRef);
      if (!building.units) throw new Error(`Cadastre listed no units for ${parcelRef}: ${building.errors.join("; ")}`);
      const residential = !!building.unitList?.some(cadastre.isResidentialFlat);
      v = { ok: true, parcelRef: parcelRef.slice(0, 14), catalanStreet, trueLat: at.lat, trueLon: at.lon, label: at.address, yearBuilt: building.yearBuilt, units: building.units, residential };
    } catch (e) {
      if (!(e instanceof Drop)) throw e; // network trouble: not cached, tried again next run
      v = { ok: false, reason: e.message, info: e.info };
    }
    cache.verify[key] = v;
    saveCache();
  }
  if (!v.ok) throw new Drop(v.reason, v.info);
  return v;
}

// ---------- case ----------
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A regex source matching `word` with or without accents, either cedilla spelling and any apostrophe. */
const loose = (word) =>
  [...deaccent(word).toLowerCase()]
    .map((ch) => ({ a: "[aàá]", e: "[eèé]", i: "[iìíï]", o: "[oòó]", u: "[uùúü]", c: "[cç]", n: "[nñ]", "'": "['’´`]" })[ch] ?? esc(ch))
    .join("");

function scrub(text, streets, number, zip) {
  const n = String(Number.parseInt(number, 10));
  const tail = String.raw`\s*,?\s*(?:n[º°o]\.?\s*|n[uú]m(?:ero|\.)?\s*)?\d{1,4}(?:\s?[-–/]\s?\d{1,4})?(?![\d.,]*\s*(?:m2|m²|metros|€|euros|años|anys|habitacion|minutos|min\b))(?!\d)`;
  const types = String.raw`(?:calle|carrer|c/|avenida|avinguda|avda\.?|av\.|passeig|paseo|p[º°]|plaza|plaça|pl\.|rambla|ronda|passatge|pasaje|travessera|traves[ií]a|gran v[ií]a)`;
  const names = [...new Set(streets.flatMap(nameTokens))].filter((t) => t.length > 2).map(loose);
  let out = text;
  if (names.length) out = out.replace(new RegExp(String.raw`(?<!\p{L})(?:${names.join("|")})${tail}`, "giu"), "[street removed]");
  out = out
    .replace(new RegExp(String.raw`(?<!\p{L})${types}\s+[^\n.;:()0-9]{0,60}?${tail}`, "giu"), "[street removed]")
    .replace(new RegExp(String.raw`(?<!\p{L})(?:n[º°]|n[uú]mero|n[uú]m\.)\s*${n}(?!\d)`, "giu"), "[number removed]");
  // a bare small number is nearly always rooms, floors or minutes, so only larger ones are removed on their own
  if (Number(n) >= 20)
    out = out.replace(new RegExp(String.raw`(?<![\d.,])${n}[A-Za-z]?(?![\d.,]*\d)(?!\s*(?:m2|m²|m\b|metros|€|euros|años|anys|%))`, "gu"), "[number removed]");
  return out.replace(new RegExp(String.raw`(?<!\d)(?:${zip ? `${esc(zip)}|` : ""}080\d{2})(?!\d)`, "g"), "[postcode removed]");
}

/** A build year only when the text states it outright; renovation years and age brackets do not count. */
function statedYear(text) {
  const m =
    /(?:constru[iïí]d[oa]|construït|construcci[oó]n?|edificad[oa])\s+(?:en|del?)\s+(?:el\s+)?(?:año\s+|any\s+)?((?:18|19|20)\d{2})(?!\d)/i.exec(text) ??
    /(?:finca|edificio|edifici)(?:\s+(?:regia|règia|cl[aá]sic[oa]|señorial))?\s+(?:de|del año|de l'any)\s+((?:18|19|20)\d{2})(?!\d)/i.exec(text);
  return m ? Number(m[1]) : undefined;
}

const letter = (v) => (/^[A-G]$/i.test(v ?? "") ? v.toUpperCase() : undefined);
function energyOf(e) {
  const kwh = e.energyEfficiency > 0 ? e.energyEfficiency : undefined; // 0 is Fotocasa's "not filled in"
  const co2 = e.environmentImpact > 0 ? e.environmentImpact : undefined;
  const energyLetter = letter(e.energyEfficiencyRatingType);
  const type = String(e.energyPerformanceCertificateType ?? "");
  const status = energyLetter || kwh || co2 ? "present" : /process|pending|tramit/i.test(type) ? "en_tramite" : /exempt|exent/i.test(type) ? "exento" : "absent";
  const placeholder = kwh >= 900 || co2 === 99 || co2 >= 200 || (kwh !== undefined && kwh === co2) || (kwh === 500 && co2 === 75) || (kwh === 200 && co2 === 100);
  return { energyLetter, kwh, co2, co2Letter: letter(e.environmentImpactRatingType) ?? null, status, placeholder };
}

async function buildCase(item, listed, district) {
  const d = await detailOf(item);
  if (d.municipality && !/^Barcelona( Capital)?$/i.test(d.municipality)) throw new Drop("listing is not in Barcelona", d.municipality);
  if (d.zipCode && !/^080\d\d$/.test(d.zipCode)) throw new Drop("listing is not in Barcelona", d.zipCode);
  // Some advertisers type the whole address into the street field, leaving the number 0: the search result's one is used then.
  const typed = !Number.parseInt(d.number, 10);
  const street = typed ? listed.street : d.street;
  const number = typed ? listed.number : d.number;
  if (!street) throw new Drop("detail page has no street");
  if (number !== listed.number) throw new Drop("search and detail numbers differ", `${listed.number} / ${number}`);
  const pinLat = d.pinLat ?? item.lat, pinLon = d.pinLon ?? item.lon;
  if (!Number.isFinite(pinLat) || !Number.isFinite(pinLon)) throw new Drop("no portal pin");
  const v = await verify(street, number, { lat: pinLat, lon: pinLon });
  // a flat for sale must sit in a building the Cadastre knows as housing (a new-build plot may not be registered yet)
  if (!v.residential && !d.isNewConstruction) throw new Drop("Cadastre parcel has no residential unit", v.label);
  if (/\d/.test(v.catalanStreet)) throw new Drop("street name contains digits", v.catalanStreet);
  const pinDistanceM = Math.round(distanceM(pinLat, pinLon, v.trueLat, v.trueLon) * 10) / 10;
  if (pinDistanceM > MAX_PIN_DISTANCE_M) throw new Drop(`pin more than ${MAX_PIN_DISTANCE_M} m from the building`, `${pinDistanceM} m, ${v.label}`);

  const e = energyOf(d.energy);
  const code = floorCode(d.floor);
  const category = d.isNewConstruction ? "new-build"
    : e.placeholder ? "placeholder-energy"
    : e.status !== "present" ? "no-energy"
    : code === "0" ? "ground"
    : code === "AT" || code === "SA" || /penthouse|attic/i.test(d.buildingSubtype ?? "") ? "top-floor"
    : "second-hand";
  const description = scrub(d.description, [street, v.catalanStreet], number, d.zipCode);
  const accuracy = item.accuracy;
  const url = SITE + item.path;
  const defined = (o) => Object.fromEntries(Object.entries(o).filter(([, x]) => x !== undefined && x !== null && x !== ""));
  return {
    id: `fotocasa-${item.id}`,
    category,
    note: `${district}; ${d.neighbourhood ?? ""}; ${url}; portal pin (${accuracy === 1 ? "EXACT" : "APPROX"})`,
    facts: defined({
      street: v.catalanStreet,
      municipality: "Barcelona",
      areaM2: d.areaM2 || undefined,
      usableM2: d.usableM2,
      floor: d.floor,
      yearBuilt: statedYear(d.description),
      energyLetter: e.energyLetter,
      energyKwhM2: e.kwh,
      co2KgM2: e.co2,
      hasElevator: d.hasElevator,
      newBuild: d.isNewConstruction || undefined,
      description,
      operation: "sale",
      rooms: d.rooms || undefined,
      bathrooms: d.bathrooms || undefined,
      priceEur: d.priceEur || undefined,
      lat: pinLat,
      lon: pinLon,
      radiusM: RADIUS_M,
    }),
    truth: { parcelRef: v.parcelRef, number },
    fotocasaMeta: {
      url,
      exactAddress: `${v.catalanStreet}, ${number}`,
      streetRaw: d.street,
      houseNumber: number,
      postalCode: d.zipCode,
      neighbourhood: d.neighbourhood,
      district,
      accuracy,
      isExact: d.isExact,
      visibilityMode: d.visibilityMode,
      pinLat,
      pinLon,
      trueLat: v.trueLat,
      trueLon: v.trueLon,
      pinDistanceM,
      cadastreYearBuilt: v.yearBuilt,
      cadastreUnits: v.units,
      cadastreLabel: v.label,
      energyStatus: e.status,
      co2Letter: e.co2Letter,
      isNewConstruction: d.isNewConstruction,
      buildingSubtype: d.buildingSubtype,
      descriptionRaw: d.description,
      photoUrls: d.photoUrls,
    },
  };
}

// ---------- collection ----------
const cases = [];
const dropped = [];
const refs = new Set();
const seen = new Set();
const drop = (item, reason, info = "") => {
  dropped.push({ id: `fotocasa-${item.id}`, address: item.ubication, reason, info });
  console.log(`  drop ${item.id} ${item.ubication}: ${reason}${info ? ` (${info})` : ""}`);
};

/** The next listing of a district that shows a house number; reads more search pages as needed. */
async function nextCandidate(d) {
  while (!d.queue.length) {
    const open = d.streams.filter((s) => !s.done);
    if (!open.length) return undefined;
    for (const s of open) {
      let page;
      try {
        page = await searchPage(d.locationId, s.isNew, s.page);
      } catch (e) {
        if (e instanceof BlockedError) throw e;
        console.warn(`Search ${d.name} new=${s.isNew} page ${s.page} failed: ${e.message}`);
        s.done = true;
        continue;
      }
      const fresh = page.items.filter((x) => x.path && !seen.has(x.id));
      // two pages in a row with nothing new, or no organic results, is the end of the list
      s.stale = fresh.length ? 0 : (s.stale ?? 0) + 1;
      s.done = !page.organic || s.stale >= 2 || s.page >= MAX_PAGES;
      s.page++;
      for (const item of fresh) {
        seen.add(item.id);
        funnel.listingsSeen++;
        const listed = parseUbication(item.ubication);
        if (!listed) continue;
        funnel.withNumber++;
        d.queue.push({ item, listed });
      }
    }
  }
  return d.queue.shift();
}

const districts = DISTRICTS.map(([name, locationId]) => ({
  name,
  locationId,
  queue: [],
  streams: [false, true].map((isNew) => ({ isNew, page: 1, done: false })),
}));

let stopped;
let errorStreak = 0;
try {
  // one verified case per district per round, so the districts stay balanced
  let active = districts;
  while (cases.length < TARGET && active.length) {
    const next = [];
    for (const d of active) {
      if (cases.length >= TARGET) break;
      let candidate;
      while ((candidate = await nextCandidate(d))) {
        const { item, listed } = candidate;
        try {
          const c = await buildCase(item, listed, d.name);
          errorStreak = 0;
          if (refs.has(c.truth.parcelRef)) { drop(item, "building already collected", c.truth.parcelRef); continue; }
          refs.add(c.truth.parcelRef);
          cases.push(c);
          funnel.verified++;
          console.log(`[${cases.length}/${TARGET}] ${d.name}: ${c.fotocasaMeta.exactAddress} -> ${c.truth.parcelRef} (${c.category}, pin ${c.fotocasaMeta.pinDistanceM} m)`);
          break;
        } catch (e) {
          if (e instanceof BlockedError) throw e;
          if (e instanceof Drop) { errorStreak = 0; drop(item, e.message, e.info); continue; }
          drop(item, "lookup error (retried on the next run)", e.message);
          if (++errorStreak >= 10) throw new Error(`10 lookups in a row failed, last: ${e.message}`);
        }
      }
      if (candidate) next.push(d);
    }
    active = next;
  }
} catch (e) {
  stopped = e.message;
  console.error(`Stopped early: ${e.message}`);
}

// ---------- output ----------
const description = `Blind cases from ${cases.length} real Fotocasa Barcelona sale listings with a Cadastre-verified exact address (collected ${new Date().toISOString().slice(0, 10)}): house number hidden in facts, street normalized to Catalan, description scrubbed of street/number, pin = Fotocasa's own map pin (radiusM = ${RADIUS_M}). Drop-in compatible with bcn-building-mcp scripts/benchmark.js; extra Fotocasa fields stored under fotocasaMeta.`;
const writeJson = (path, value) => writeAtomic(path, JSON.stringify(value, null, 2) + "\n");

if (!cases.length) {
  console.error("No verified cases; nothing written to the output file.");
  process.exitCode = 1;
} else writeJson(OUT, { description, cases });

let splitNote = "not requested";
if (args.split) {
  if (cases.length < 80) splitNote = `skipped: ${cases.length} verified cases, 80 needed (existing split files were left as they are)`;
  else {
    // splitCases stratifies on `category`, so give it district + category as the stratum
    const parts = splitCases(cases.map((c) => ({ id: c.id, category: `${c.fotocasaMeta.district}|${c.category}`, truth: c.truth })));
    const byId = new Map(cases.map(({ fotocasaMeta, ...c }) => [c.id, c]));
    const trainRefs = new Set(parts.train.map((c) => c.truth.parcelRef));
    if (parts.holdout.some((c) => trainRefs.has(c.truth.parcelRef))) throw new Error("train and holdout share a parcelRef");
    const stem = OUT.replace(/(\.cases)?\.json$/, "");
    for (const [name, list] of Object.entries(parts))
      writeJson(`${stem}.${name}.json`, { description: `${name} part of ${stem.split("/").pop()}.cases.json (split.js: stratified by district + category, ordered by id hash, 30 % held out)`, cases: list.map((c) => byId.get(c.id)) });
    splitNote = `train ${parts.train.length} / holdout ${parts.holdout.length}, 0 shared parcelRefs`;
  }
}

const tally = (xs) => [...xs.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map())].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])));
const table = (head, rows) => [`| ${head.join(" | ")} |`, `|${head.map((_, i) => (i ? "---:" : "---")).join("|")}|`, ...rows.map((r) => `| ${r.map((x) => String(x).replace(/\|/g, "/")).join(" | ")} |`)].join("\n");
function pinRow(name, xs) {
  if (!xs.length) return [name, 0, "–", "–", "–", "–", "–"];
  const s = [...xs].sort((a, b) => a - b);
  const median = (s[Math.floor((s.length - 1) / 2)] + s[Math.floor(s.length / 2)]) / 2;
  return [name, s.length, ...[s[0], median, s.reduce((a, b) => a + b, 0) / s.length, s[Math.ceil(s.length * 0.9) - 1], s.at(-1)].map((x) => x.toFixed(1))];
}
const pins = (accuracy) => cases.filter((c) => accuracy === undefined || c.fotocasaMeta.accuracy === accuracy).map((c) => c.fotocasaMeta.pinDistanceM);
const energyKind = (c) =>
  c.category === "placeholder-energy" || energyOf({ energyEfficiency: c.facts.energyKwhM2, environmentImpact: c.facts.co2KgM2 }).placeholder ? "Placeholder values"
  : c.facts.energyKwhM2 || c.facts.co2KgM2 ? "Numeric values"
  : c.facts.energyLetter ? "Letter only"
  : `No data (${c.fotocasaMeta.energyStatus})`;

const summary = `# Fotocasa Barcelona Benchmark Dataset — Summary

**Generated:** ${new Date().toISOString().slice(0, 10)}
**Output file:** \`${relative(root, OUT).startsWith("..") ? OUT : relative(root, OUT)}\`
**Target:** ${TARGET} · **Verified:** ${cases.length}
**Train/holdout split:** ${splitNote}
${stopped ? `\n**Run stopped early:** ${stopped}\n` : ""}
## Funnel

${table(["Stage", "Count"], [
  ["Search pages read", funnel.searchPages],
  ["Unique listings seen", funnel.listingsSeen],
  ["…showing street + one house number", funnel.withNumber],
  ["Detail pages read", funnel.detailsRead],
  ["Verified unique buildings", funnel.verified],
  ["Dropped", dropped.length],
])}

## Districts

${table(["District", "Cases"], tally(cases.map((c) => c.fotocasaMeta.district)))}

## Categories

${table(["Category", "Cases"], tally(cases.map((c) => c.category)))}

## Energy data

${table(["Energy", "Cases"], tally(cases.map(energyKind)))}

## Portal pin to Cadastre building (metres)

${table(["Pins", "n", "Min", "Median", "Mean", "P90", "Max"], [pinRow("All", pins()), pinRow("accuracy=1", pins(1)), pinRow("accuracy=0", pins(0))])}

## Drop reasons

${table(["Reason", "Count"], tally(dropped.map((d) => d.reason)))}

${dropped.length ? table(["ID", "Listing address", "Reason", "Detail"], dropped.map((d) => [d.id, d.address, d.reason, d.info ?? ""])) : "Nothing was dropped."}
`;
writeAtomic(SUMMARY, summary);
console.log(`${cases.length} cases -> ${OUT}\nsummary -> ${SUMMARY}\nsplit: ${splitNote}`);
if (stopped) process.exitCode = 1;
