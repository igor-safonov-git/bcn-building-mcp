// Expands the Idealista benchmark from already scraped detail pages: verifies each building against the Cadastre and adds
// the new cases to fixtures/idealista.cases.json. Existing cases and drop entries are kept exactly as they are.
//
//   npm run build
//   node scripts/collect-idealista.mjs [--scraped-dir /tmp/idealista-expand/scraped]
//        [--candidates /tmp/idealista-expand/candidates.json] [--existing fixtures/idealista.cases.json]
//        [--out fixtures/idealista.cases.json] [--summary fixtures/idealista.SUMMARY.md] [--split]
//        [--max-total 150] [--cache /tmp/idealista-verify-cache.json]
//
// Relative paths given on the command line are resolved against the current directory, the defaults against the repo root.
// Idealista itself is never contacted. Cadastre/geocoder verdicts are cached for good, so a rerun is fast.
import { readFileSync, writeFileSync, renameSync, mkdirSync, readdirSync } from "node:fs";
import { resolve, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, isDeepStrictEqual } from "node:util";

const root = fileURLToPath(new URL("..", import.meta.url));
const load = (p) => import(new URL(`../dist/${p}`, import.meta.url));
const [{ initNodeData }, { geocode }, cadastre, { fetchAddresses, resolvePortal }, { bboxAround, distanceM }, { streetTokens, deaccent, floorCode }, { splitCases }] =
  await Promise.all(["nodeData.js", "geocode.js", "cadastre.js", "cadastreAddress.js", "geo.js", "findListing.js", "scripts/split.js"].map(load));

const { values: args } = parseArgs({
  options: {
    "scraped-dir": { type: "string", default: "/tmp/idealista-expand/scraped" },
    candidates: { type: "string", default: "/tmp/idealista-expand/candidates.json" },
    existing: { type: "string" },
    out: { type: "string" },
    summary: { type: "string" },
    split: { type: "boolean", default: false },
    "max-total": { type: "string", default: "150" },
    cache: { type: "string", default: "/tmp/idealista-verify-cache.json" },
  },
});
const MAX_TOTAL = Number(args["max-total"]);
if (!Number.isInteger(MAX_TOTAL) || MAX_TOTAL <= 0) throw new Error(`--max-total must be a positive integer, got "${args["max-total"]}"`);
const path = (given, fallback) => (given ? resolve(given) : join(root, fallback));
const SCRAPED = resolve(args["scraped-dir"]);
const CANDIDATES = resolve(args.candidates);
const EXISTING = path(args.existing, "fixtures/idealista.cases.json");
const OUT = path(args.out, "fixtures/idealista.cases.json");
const SUMMARY = path(args.summary, "fixtures/idealista.SUMMARY.md");
const CACHE = resolve(args.cache);
process.chdir(root); // initNodeData looks for public-data/ in the working directory
initNodeData();

const RADIUS_M = 180;
const MAX_PIN_EXACT_M = 150;
const MAX_PIN_APPROX_M = 100;
const SYNTHETIC_PIN_M = 95; // used when a listing has no map pin, as in the original collection
const DISTRICTS = ["Ciutat Vella", "Eixample", "Gràcia", "Horta Guinardó", "Les Corts", "Nou Barris", "Sant Andreu", "Sant Martí", "Sants-Montjuïc", "Sarrià-Sant Gervasi"];
const districtKey = (s) => deaccent(s ?? "").toLowerCase().replace(/[^a-z]/g, "");
const DISTRICT_BY_KEY = new Map(DISTRICTS.map((d) => [districtKey(d), d]));

// ---------- files and cache ----------
function writeAtomic(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, text);
  renameSync(`${file}.tmp`, file);
}
const writeJson = (file, value) => writeAtomic(file, JSON.stringify(value, null, 2) + "\n");
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
function readOptional(file) {
  try {
    return readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return undefined;
    throw e;
  }
}

const CACHE_VERSION = 1;
let cache = { version: CACHE_VERSION, verify: {} };
try {
  const saved = readJson(CACHE);
  if (saved.version === CACHE_VERSION) cache = saved;
} catch (e) {
  if (e.code !== "ENOENT") console.warn(`Ignoring unreadable cache ${CACHE}: ${e.message}`);
}
const saveCache = () => writeAtomic(CACHE, JSON.stringify(cache));

class Drop extends Error {
  constructor(reason, info = "") {
    super(reason);
    this.info = info;
  }
}

// ---------- Idealista page ----------
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const decode = (s) =>
  s.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (all, e) => {
    if (e[0] !== "#") return ENTITIES[e.toLowerCase()] ?? all;
    const code = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1));
    return code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });
const text = (html) => decode(html.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]*>/g, "")).replace(/[^\S\n]+/g, " ").trim();
const listItems = (html) => [...html.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/g)].map((m) => text(m[1]).replace(/\s+/g, " ")).filter(Boolean);
/** "1.234" -> 1234, "36,5" -> 36.5 */
const num = (s) => (s === undefined ? undefined : Number(s.replace(/\./g, "").replace(",", ".")));

const NUMBER = /^\d{1,4}\s?[A-Za-z]?$/;
/** "Calle Amics, 12" -> { street, number }; throws for "s/n", ranges, several numbers or no number. */
function parseAddress(address) {
  const parts = address.split(",").map((s) => s.trim()).filter(Boolean);
  if (parts.length === 1) {
    const m = /^(.*?\D)\s+(\d{1,4}\s?[A-Za-z]?)$/.exec(parts[0]); // number written without a comma
    if (m) parts.splice(0, 1, m[1].trim(), m[2]);
  }
  const [street, number] = parts;
  if (parts.length !== 2 || !NUMBER.test(number) || Number.parseInt(number, 10) === 0 || /\d\s*[-–/]\s*$|\bs\s*\/\s*n\b/i.test(street))
    throw new Drop("no single house number (s/n, range or several numbers)", address);
  return { street, number: number.replace(/\s/g, "").toUpperCase() };
}

/** Consumption / emissions block: values, letters and the certificate status. */
function parseEnergy(html) {
  const block = /<h2[^>]*>\s*Certificado energético[^<]*<\/h2>\s*<div class="details-property_features">([\s\S]*?)<\/ul>/.exec(html)?.[1] ?? "";
  const out = {};
  for (const li of block.split(/<li\b[^>]*>/).slice(1)) {
    const plain = text(li);
    const key = /^\s*Consumo/i.test(plain) ? "kwh" : /^\s*Emisiones/i.test(plain) ? "co2" : undefined;
    const letter = /icon-energy-c-([a-g])\b/i.exec(li)?.[1].toUpperCase();
    if (!key) continue;
    const value = /:\s*([\d.]+(?:,\d+)?)/.exec(plain)?.[1];
    if (value !== undefined) out[key] = num(value);
    if (letter) out[`${key}Letter`] = letter;
  }
  const present = [out.kwh, out.co2, out.kwhLetter, out.co2Letter].some((x) => x !== undefined);
  const plain = text(block);
  out.status = present ? "present" : /tr[aá]mite/i.test(plain) ? "in-progress" : /exent/i.test(plain) ? "exempt" : "missing";
  const { kwh, co2 } = out;
  out.placeholder = kwh >= 900 || co2 === 99 || co2 >= 200 || (kwh !== undefined && kwh === co2) || (kwh === 500 && co2 === 75) || (kwh === 200 && co2 === 100);
  return out;
}

function parsePage(page) {
  const html = page.rawHtml ?? "";
  const h1 = text(/<span class="main-info__title-main">([\s\S]*?)<\/span>/.exec(html)?.[1] ?? "");
  const header = listItems(/<div id="headerMap"[^>]*>([\s\S]*?)<\/ul>/.exec(html)?.[1] ?? "");
  if (!h1 || !header.length) throw new Drop("page has no listing title or address block (removed or blocked page?)");
  const di = header.findIndex((x) => /^Distrito /i.test(x));
  const municipality = di >= 0 ? header[di + 1] : undefined;
  if (municipality !== "Barcelona") throw new Drop("listing is not in Barcelona", municipality ?? header.join(" | "));
  const district = DISTRICT_BY_KEY.get(districtKey(header[di].replace(/^Distrito /i, "")));
  if (!district) throw new Drop("unknown district", header[di]);
  const neighbourhood = header.find((x) => /^Barrio /i.test(x))?.replace(/^Barrio /i, "") ?? "";
  const listed = parseAddress(header[0]);
  const titled = /\ben venta en (.+)$/i.exec(h1)?.[1];
  if (titled && parseAddress(titled).number !== listed.number) throw new Drop("title and address block numbers differ", `${titled} / ${header[0]}`);

  const mapUrl = /"map":\{"src":"([^"]+)"/.exec(html)?.[1] ?? "";
  const center = /[?&]center=(-?\d+\.\d+)(?:%2C|,)(-?\d+\.\d+)/i.exec(mapUrl);
  const addressVisibility = /"addressVisibility":"(\w+)"/.exec(html)?.[1] ?? "";

  const from = html.indexOf('<div class="details-property">');
  const features = from < 0 ? [] : listItems(html.slice(from, html.indexOf("</section>", from)));
  const feature = (re) => features.map((f) => re.exec(f)).find(Boolean);
  const rooms = feature(/^(\d+) habitaci/i)?.[1] ?? (feature(/^Sin habitación/i) ? "0" : undefined);
  const outdoors = features.filter((f) => /^(Terraza|Balcón)/i.test(f)).join(" ");

  const gallery = html.slice(Math.max(0, html.indexOf("fullScreenGalleryPics")));
  const pics = [...gallery.slice(0, gallery.indexOf("}]") + 2).matchAll(/"isPlan":(true|false)[\s\S]*?imageDataService:"([^"]+)"/g)];
  const photoUrls = [...new Set([...pics.filter((m) => m[1] === "true"), ...pics.filter((m) => m[1] === "false")].map((m) => m[2]))].slice(0, 8);

  return {
    ...listed,
    municipality,
    district,
    neighbourhood,
    postalCode: /\b080\d\d\b/.exec(header.join(" "))?.[0],
    pinLat: center ? Number(center[1]) : undefined,
    pinLon: center ? Number(center[2]) : undefined,
    addressVisibility,
    priceEur: num(/<span class="info-data-price">\s*<span class="txt-bold">([\d.]+)<\/span>/.exec(html)?.[1]),
    areaM2: num(feature(/([\d.]+) m² construidos/i)?.[1]),
    usableM2: num(feature(/([\d.]+) m² útiles/i)?.[1]),
    rooms: num(rooms),
    bathrooms: num(feature(/^(\d+) baños?\b/i)?.[1]),
    floor: feature(/^(?:\d+ª planta|Planta \d|Bajo|Entreplanta|S[oó]tano|Semi-s[oó]tano).*/i)?.[0],
    yearBuilt: num(feature(/^Construido en (\d{4})/i)?.[1]),
    orientation: feature(/^Orientación (.+)$/i)?.[1],
    hasElevator: feature(/^Con ascensor/i) ? true : feature(/^Sin ascensor/i) ? false : undefined,
    hasTerrace: /terraza/i.test(outdoors) || undefined,
    hasBalcony: /balcón/i.test(outdoors) || null,
    isNewConstruction: !!feature(/obra nueva/i) || /^\*\*Obra nueva\*\*/m.test(page.markdown ?? ""),
    isAttic: /^Ático\b/i.test(h1),
    energy: parseEnergy(html),
    description: text(/<div class="adCommentsLanguage[^>]*>([\s\S]*?)<\/div>/.exec(html)?.[1] ?? ""),
    photoUrls,
  };
}

// ---------- ground truth ----------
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

const PREFIXES = [
  ["Gran Via", /^gran\s+v[ií]a(?!\p{L})/iu],
  ["Carrer", /^(?:calle(?!\p{L})|c\/|c\.)/iu],
  ["Avinguda", /^(?:avenida(?!\p{L})|avda\.?|av\.)/iu],
  ["Plaça", /^(?:plaza(?!\p{L})|pza\.?|pl\.)/iu],
  ["Passeig", /^(?:paseo(?!\p{L})|p\.?º|pso\.)/iu],
  ["Ronda", /^(?:ronda(?!\p{L})|rda\.)/iu],
  ["Rambla", /^(?:rambla(?!\p{L})|rbla\.)/iu],
  ["Travessera", /^(?:trave(?:s|ss)era(?!\p{L})|traves[ií]a(?!\p{L})|trav\.)/iu],
  ["Passatge", /^(?:pasaje(?!\p{L})|pje\.?)/iu],
  ["Carretera", /^(?:carretera(?!\p{L})|ctra\.)/iu],
  ["Camí", /^(?:camino(?!\p{L})|cno\.)/iu],
  ["Via", /^v[ií]a(?!\p{L})/iu],
];
function catalanise(street) {
  const s = street.replace(/^(?:calle|c\/)\s+(?=(?:carrer|avinguda|passeig|plaça|passatge|rambla|ronda|via|gran)\b)/i, ""); // "Calle Via X"
  for (const [catalan, re] of PREFIXES) {
    const m = re.exec(s);
    if (m) return `${catalan} ${s.slice(m[0].length).trim()}`;
  }
  return s;
}

/**
 * Street + number -> parcel through the Cadastre's address points around `near`. A number that only exists with a letter
 * on several parcels is ambiguous. Returns null when the Cadastre has no such point there.
 */
async function parcelByAddressPoint(near, street, number, radiusM) {
  const points = await fetchAddresses(bboxAround(near.lat, near.lon, radiusM));
  const exact = points.filter((p) => p.portal === number);
  const pool = exact.length ? exact : points;
  const hit = resolvePortal(pool, nameTokens(street), number, near);
  if (!hit) return null;
  if (!exact.length && new Set(pool.filter((p) => resolvePortal([p], nameTokens(street), number)).map((p) => p.parcelRef)).size > 1)
    throw new Drop("number exists only as lettered portals on several parcels");
  return hit;
}

/** The parcel for one spelling of the street; `pin` is where to look when the geocoder lacks the number. */
async function locate(street, original, number, pin) {
  const geo = await geocode(`${street} ${number}, Barcelona`);
  if (!geo) throw new Drop("geocoder found no match");
  if (geo.municipality !== "Barcelona") throw new Drop("resolved outside Barcelona", geo.label);
  const label = /^(.*?)\s+(\d+)\s?[A-Za-z]?(?:\s?[-–]\s?(\d+)\s?[A-Za-z]?)?\s*,/.exec(geo.label);
  const catalanStreet = label?.[1].trim();
  if (!catalanStreet || !sameStreet(original, catalanStreet)) throw new Drop("geocoder returned another street", geo.label);
  const want = Number.parseInt(number, 10);
  const found = { catalanStreet, geoLabel: geo.label, geoPostalCode: geo.postalCode };
  if (Number(label[2]) !== want && Number(label[3]) !== want) {
    // the geocoder snapped to a neighbour: only an address point carrying this very number is accepted
    const hit = pin && (await parcelByAddressPoint(pin, catalanStreet, number, MAX_PIN_EXACT_M));
    if (!hit) throw new Drop("geocoder returned another house number", geo.label);
    // the geocoder's label and postcode belong to the neighbour, so they are not kept
    return { catalanStreet, geoLabel: `${catalanStreet} ${number}, Barcelona`, parcelRef: hit.parcelRef, postalCode: hit.postalCode, via: "address-point" };
  }
  const hit = await parcelByAddressPoint(geo, catalanStreet, number, 100);
  if (hit) return { ...found, parcelRef: hit.parcelRef, postalCode: hit.postalCode, via: "address-point" };
  const { ref } = await cadastre.parcelFromCoords(geo.lat, geo.lon);
  if (!ref) throw new Drop("no Cadastre parcel for the address");
  return { ...found, parcelRef: ref, via: "coordinates" };
}

async function verifySpelling(spelling, original, number, pin) {
  const { parcelRef, via, ...found } = await locate(spelling, original, number, pin);
  const at = await cadastre.coordsFromRef(parcelRef);
  if (at.lat === undefined) throw new Error(`Cadastre returned no coordinates for ${parcelRef}`);
  if (!/\bBARCELONA \(BARCELONA\)/.test(at.address ?? "")) throw new Drop("parcel is not in Barcelona", at.address);
  if (via === "coordinates") {
    const numbers = (at.address.match(/\s\d+/g) ?? []).map(Number);
    if (!numbers.includes(Number.parseInt(number, 10))) throw new Drop("Cadastre parcel has another house number", at.address);
    if (!sameStreet(found.catalanStreet, at.address.replace(/^\S+\s+/, "").replace(/\s\d.*$/, ""))) throw new Drop("Cadastre parcel is on another street", at.address);
  }
  const building = await cadastre.buildingFromRef(parcelRef);
  if (!building.units) throw new Error(`Cadastre listed no units for ${parcelRef}: ${building.errors.join("; ")}`);
  if (!building.unitList?.some(cadastre.isResidentialFlat)) throw new Drop("Cadastre parcel has no residential unit", at.address);
  return {
    ...found,
    parcelRef: parcelRef.slice(0, 14),
    portalMatch: via === "address-point",
    trueLat: at.lat,
    trueLon: at.lon,
    yearBuilt: building.yearBuilt,
    units: building.units,
  };
}

/** Tries the Catalan spelling first, then the listing's own. Network errors propagate and are not cached. */
async function verify(street, number, pin) {
  const key = `v1|${street}|${number}|${pin ? `${pin.lat.toFixed(5)},${pin.lon.toFixed(5)}` : "no-pin"}`;
  let v = cache.verify[key];
  if (!v) {
    let failure;
    for (const spelling of new Set([catalanise(street), street])) {
      try {
        v = { ok: true, ...(await verifySpelling(spelling, street, number, pin)) };
        break;
      } catch (e) {
        if (!(e instanceof Drop)) throw e;
        failure ??= e;
      }
    }
    v ??= { ok: false, reason: failure.message, info: failure.info };
    cache.verify[key] = v;
    saveCache();
  }
  if (!v.ok) throw new Drop(v.reason, v.info);
  return v;
}

// ---------- leak scrubbing ----------
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A regex source matching `word` with or without accents, either cedilla spelling and any apostrophe. */
const loose = (word) =>
  [...deaccent(word).toLowerCase()]
    .map((ch) => ({ a: "[aàá]", e: "[eèé]", i: "[iìíï]", o: "[oòó]", u: "[uùúü]", c: "[cç]", n: "[nñ]", "'": "['’´`]" })[ch] ?? esc(ch))
    .join("");
const POSTCODE = /(?<![\d.,])080\d{2}(?![\d]|[.,]\d)/g;
const NUMBER_MARK = String.raw`(?<!\p{L})(?:n\.?\s?[º°]|n[uú]mero|n[uú]m\.?)\s*[:.]?\s*\d{1,4}(?!\d)`;
const streetWords = (streets) => [...new Set(streets.flatMap(nameTokens))].filter((t) => t.length > 2).map(loose);

function scrub(description, streets, number) {
  const n = String(Number.parseInt(number, 10));
  const tail = String.raw`\s*,?\s*(?:n\.?\s?[º°o]\.?\s*|n[uú]m(?:ero|\.)?\s*)?(?::\s*)?\d{1,4}(?:\s?[-–/]\s?\d{1,4})?(?![\d.,]*\s*(?:m2|m²|metros|€|euros|años|anys|habitacion|minutos|min\b))(?!\d)`;
  const types = String.raw`(?:calle|carrer|c/|avenida|avinguda|avda\.?|av\.|passeig|paseo|p[º°]|plaza|plaça|pl\.|rambla|ronda|passatge|pasaje|travessera|traves[ií]a|gran v[ií]a|carretera|camino|camí|v[ií]a)`;
  const names = streetWords(streets);
  let out = description.replace(POSTCODE, "[postcode removed]");
  if (names.length) out = out.replace(new RegExp(String.raw`(?<!\p{L})(?:${names.join("|")})${tail}`, "giu"), "[street removed]");
  out = out
    .replace(new RegExp(String.raw`(?<!\p{L})${types}\s+[^\n.;:()0-9]{0,60}?${tail}`, "giu"), "[street removed]")
    .replace(new RegExp(NUMBER_MARK, "giu"), "[number removed]");
  // a bare small number is nearly always rooms, floors or minutes, so only larger ones are removed on their own
  if (Number(n) >= 20)
    out = out.replace(new RegExp(String.raw`(?<![\d.,])${n}[A-Za-z]?(?![\d.,]*\d)(?!\s*(?:m2|m²|m\b|metros|€|euros|años|anys|%))`, "gu"), "[number removed]");
  return out;
}

/** What still gives the address away, checked independently of scrub(); null when clean. */
function leakIn(description, streets, number) {
  const postcode = new RegExp(POSTCODE.source).exec(description);
  if (postcode) return `postcode ${postcode[0]}`;
  const names = streetWords(streets);
  if (!names.length) return null;
  const near = new RegExp(String.raw`(?<!\p{L})(?:${names.join("|")})[\s,.:–-]{0,4}(?:n\S{0,6}\s*)?${Number.parseInt(number, 10)}(?![\d]|[.,]\d)(?!\s*(?:m2|m²|metros|€|euros|años|anys|min))`, "iu").exec(description);
  return near ? `street + number "${near[0]}"` : null;
}

// ---------- case ----------
function hashAngle(id) {
  let h = 2166136261;
  for (const ch of id) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  return (h / 2 ** 32) * 2 * Math.PI;
}

async function buildCase({ page, d }) {
  const hasPin = Number.isFinite(d.pinLat) && Number.isFinite(d.pinLon);
  const v = await verify(d.street, d.number, hasPin ? { lat: d.pinLat, lon: d.pinLon } : undefined);
  if (/\d/.test(v.catalanStreet)) throw new Drop("street name contains digits", v.catalanStreet);
  let pinDistanceM = null;
  if (hasPin) {
    pinDistanceM = Math.round(distanceM(d.pinLat, d.pinLon, v.trueLat, v.trueLon) * 10) / 10;
    const max = d.addressVisibility === "EXACT" ? MAX_PIN_EXACT_M : MAX_PIN_APPROX_M;
    if (pinDistanceM > max) throw new Drop(`pin more than ${max} m from the building`, `${pinDistanceM} m, ${v.geoLabel}`);
  }
  const angle = hashAngle(page.id);
  const lat = hasPin ? d.pinLat : Number((v.trueLat + (SYNTHETIC_PIN_M * Math.cos(angle)) / 111320).toFixed(7));
  const lon = hasPin ? d.pinLon : Number((v.trueLon + (SYNTHETIC_PIN_M * Math.sin(angle)) / (111320 * Math.cos((v.trueLat * Math.PI) / 180))).toFixed(7));

  const e = d.energy;
  const code = floorCode(d.floor);
  const category = d.isNewConstruction ? "new-build"
    : e.placeholder ? "placeholder-energy"
    : e.status !== "present" ? "no-energy"
    : code === "0" || /^bajo\b/i.test(d.floor ?? "") ? "ground"
    : d.isAttic || code === "AT" || code === "SA" ? "top-floor"
    : "second-hand";
  const streets = [d.street, v.catalanStreet];
  const description = scrub(d.description, streets, d.number);
  const leak = leakIn(description, streets, d.number);
  if (leak) throw new Drop("description still leaks the address after scrubbing", leak);
  const postalCode = d.postalCode ?? v.postalCode ?? v.geoPostalCode ?? "";
  const url = page.url;
  const defined = (o) => Object.fromEntries(Object.entries(o).filter(([, x]) => x !== undefined && x !== null && x !== ""));
  return {
    id: page.id,
    category,
    note: `${d.district}; ${d.neighbourhood}; ${url}; ${hasPin ? `portal pin (${d.addressVisibility === "EXACT" ? "EXACT" : "APPROX"})` : `pin = truth moved ${SYNTHETIC_PIN_M} m`}`,
    facts: defined({
      street: v.catalanStreet,
      municipality: "Barcelona",
      areaM2: d.areaM2,
      usableM2: d.usableM2,
      floor: d.floor,
      yearBuilt: d.yearBuilt,
      energyLetter: e.kwhLetter,
      energyKwhM2: e.kwh,
      co2KgM2: e.co2,
      orientation: d.orientation,
      hasElevator: d.hasElevator,
      hasTerrace: d.hasTerrace,
      newBuild: d.isNewConstruction || undefined,
      description,
      operation: "sale",
      rooms: d.rooms,
      bathrooms: d.bathrooms,
      priceEur: d.priceEur,
      lat,
      lon,
      radiusM: RADIUS_M,
    }),
    truth: { parcelRef: v.parcelRef, number: d.number },
    idealistaMeta: {
      url,
      exactAddress: `${v.catalanStreet}, ${d.number}`,
      catalanStreet: v.catalanStreet,
      houseNumber: d.number,
      postalCode,
      neighbourhood: d.neighbourhood,
      district: d.district,
      addressVisibility: hasPin ? d.addressVisibility : "",
      pinLat: hasPin ? d.pinLat : null,
      pinLon: hasPin ? d.pinLon : null,
      trueLat: v.trueLat,
      trueLon: v.trueLon,
      pinDistanceM,
      cadastreYearBuilt: v.yearBuilt ?? null,
      cadastreUnits: v.units,
      cadastreLabel: v.geoLabel,
      cadastrePortalMatch: v.portalMatch,
      co2Letter: e.co2Letter ?? null,
      energyStatus: e.status,
      hasBalcony: d.hasBalcony,
      descriptionRaw: d.description,
      photoUrls: d.photoUrls,
    },
  };
}

// ---------- collection ----------
const existingText = readOptional(EXISTING);
if (existingText === undefined) throw new Error(`--existing ${EXISTING} not found`);
const existing = JSON.parse(existingText);
const cases = [...existing.cases];
const dropped = [...(existing.dropped ?? [])];
const ids = new Set(cases.map((c) => c.id));
const refs = new Set(cases.map((c) => c.truth.parcelRef.slice(0, 14)));
const droppedIds = new Set(dropped.map((x) => x.id));
const newDrops = [];
const lookupErrors = [];

const candidateFile = readJson(CANDIDATES);
const scraped = new Map(
  readdirSync(SCRAPED).filter((f) => f.endsWith(".json")).sort().map((f) => {
    const page = readJson(join(SCRAPED, f));
    return [page.id, page];
  }),
);
// candidates keep their order; scraped pages that are not listed there come after them
const order = [...new Set([...(candidateFile.candidates ?? []).map((c) => c.id), ...scraped.keys()])];
const funnel = { candidates: candidateFile.candidates?.length ?? 0, scraped: scraped.size, notScraped: 0, alreadyKnown: 0, parsed: 0, checked: 0, added: 0 };

function drop(page, d, reason, info = "") {
  const entry = {
    id: page.id,
    url: page.url,
    exactAddress: d ? `${d.street}, ${d.number}` : (page.title ?? ""),
    district: d?.district ?? "",
    barri: d?.neighbourhood ?? "",
    reason: info ? `${reason} (${info})` : reason,
  };
  dropped.push(entry);
  newDrops.push({ ...entry, kind: reason });
  console.log(`  drop ${page.id} ${entry.exactAddress}: ${entry.reason}`);
}

const queues = new Map(DISTRICTS.map((name) => [name, []]));
for (const id of order) {
  if (ids.has(id) || droppedIds.has(id)) { funnel.alreadyKnown++; continue; }
  const page = scraped.get(id);
  if (!page) { funnel.notScraped++; continue; }
  try {
    const d = parsePage(page);
    funnel.parsed++;
    queues.get(d.district).push({ page, d });
  } catch (e) {
    if (!(e instanceof Drop)) throw e;
    drop(page, undefined, e.message, e.info);
  }
}

const count = new Map(DISTRICTS.map((name) => [name, cases.filter((c) => c.idealistaMeta.district === name).length]));
let stopped;
let errorStreak = 0;
while (cases.length < MAX_TOTAL) {
  // the next candidate comes from the district with the fewest cases that still has one
  const name = DISTRICTS.filter((n) => queues.get(n).length).sort((a, b) => count.get(a) - count.get(b))[0];
  if (!name) break;
  const candidate = queues.get(name).shift();
  const { page, d } = candidate;
  funnel.checked++;
  try {
    const c = await buildCase(candidate);
    errorStreak = 0;
    if (refs.has(c.truth.parcelRef)) { drop(page, d, "building already collected", c.truth.parcelRef); continue; }
    refs.add(c.truth.parcelRef);
    ids.add(c.id);
    cases.push(c);
    count.set(name, count.get(name) + 1);
    funnel.added++;
    console.log(`[${cases.length}/${MAX_TOTAL}] ${name}: ${c.idealistaMeta.exactAddress} -> ${c.truth.parcelRef} (${c.category}, pin ${c.idealistaMeta.pinDistanceM} m)`);
  } catch (e) {
    if (e instanceof Drop) { errorStreak = 0; drop(page, d, e.message, e.info); continue; }
    // not a verdict on the listing: left out of `dropped`, so the next run tries it again
    lookupErrors.push({ id: page.id, error: e.message });
    console.warn(`  lookup error ${page.id}: ${e.message}`);
    if (++errorStreak >= 10) {
      stopped = `10 lookups in a row failed, last: ${e.message}`;
      console.error(`Stopped early: ${stopped}`);
      break;
    }
  }
}

// ---------- audit (before anything is written) ----------
const fail = (message) => { throw new Error(`Audit failed, nothing written: ${message}`); };
const repeated = (xs) => [...new Set(xs.filter((x, i) => xs.indexOf(x) !== i))];
const added = cases.slice(existing.cases.length);
const dupIds = repeated(cases.map((c) => c.id));
const dupRefs = repeated(cases.map((c) => c.truth.parcelRef.slice(0, 14)));
if (dupIds.length) fail(`duplicate ids ${dupIds.join(", ")}`);
if (dupRefs.length) fail(`duplicate parcelRefs ${dupRefs.join(", ")}`);
if (!isDeepStrictEqual(cases.slice(0, existing.cases.length), JSON.parse(existingText).cases)) fail("an existing case was modified");
const newDigits = added.filter((c) => /\d/.test(c.facts.street));
if (newDigits.length) fail(`digits in facts.street: ${newDigits.map((c) => c.id).join(", ")}`);
const oldDigits = existing.cases.filter((c) => /\d/.test(c.facts.street)).map((c) => `${c.id} ("${c.facts.street}")`);
if (oldDigits.length) console.warn(`Pre-existing digits in facts.street (left unchanged): ${oldDigits.join(", ")}`);
for (const c of added) {
  const leak = leakIn(c.facts.description ?? "", [c.facts.street], c.truth.number);
  if (leak) fail(`${c.id}: ${leak} in facts.description`);
}

let parts;
let splitNote = "not requested";
if (args.split) {
  // splitCases stratifies on `category`, so give it district + category as the stratum
  const split = splitCases(cases.map((c) => ({ id: c.id, category: `${c.idealistaMeta.district}|${c.category}`, truth: c.truth })));
  const trainRefs = new Set(split.train.map((c) => c.truth.parcelRef.slice(0, 14)));
  if (split.holdout.some((c) => trainRefs.has(c.truth.parcelRef.slice(0, 14)))) fail("train and holdout share a parcelRef");
  const byId = new Map(cases.map(({ idealistaMeta, ...c }) => [c.id, c]));
  parts = Object.entries(split).map(([name, list]) => [name, list.map((c) => byId.get(c.id))]);
  splitNote = `train ${split.train.length} / holdout ${split.holdout.length}, 0 shared parcelRefs`;
}

// ---------- output ----------
const today = new Date().toISOString().slice(0, 10);
const description = `Blind cases from ${cases.length} real Idealista Barcelona sale listings with a Cadastre-verified exact address (collected up to ${today}): house number hidden in facts, street normalized to Catalan, description scrubbed of street/number, pin = Idealista's own map pin (radiusM = ${RADIUS_M}). Drop-in compatible with bcn-building-mcp scripts/benchmark.js; extra Idealista fields stored under idealistaMeta.`;
writeJson(OUT, added.length ? { ...existing, description, generatedAt: today, totalCases: cases.length, cases, dropped } : { ...existing, cases, dropped });
const stem = OUT.replace(/(\.cases)?\.json$/, "");
for (const [name, list] of parts ?? [])
  writeJson(`${stem}.${name}.json`, { description: `${name} part of ${stem.split("/").pop()}.cases.json (split.js: stratified by district + category, ordered by id hash, 30 % held out)`, cases: list });

// ---------- summary ----------
const tally = (xs) => [...xs.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map())].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])));
const cell = (x) => String(x).replace(/\|/g, "/").replace(/\s+/g, " ");
const table = (head, rows) => [`| ${head.join(" | ")} |`, `|${head.map((_, i) => (i ? "---:" : "---")).join("|")}|`, ...rows.map((r) => `| ${r.map(cell).join(" | ")} |`)].join("\n");
function pinRow(name, xs) {
  if (!xs.length) return [name, 0, "–", "–", "–", "–", "–"];
  const s = [...xs].sort((a, b) => a - b);
  const median = (s[Math.floor((s.length - 1) / 2)] + s[Math.floor(s.length / 2)]) / 2;
  return [name, s.length, ...[s[0], median, s.reduce((a, b) => a + b, 0) / s.length, s[Math.ceil(s.length * 0.9) - 1], s.at(-1)].map((x) => x.toFixed(1))];
}
const pins = (list) => list.map((c) => c.idealistaMeta.pinDistanceM).filter((x) => typeof x === "number");
const energyKind = (c) =>
  c.category === "placeholder-energy" ? "Placeholder values"
  : c.facts.energyKwhM2 !== undefined || c.facts.co2KgM2 !== undefined ? "Numeric values"
  : c.facts.energyLetter ? "Letter only"
  : `No data (${c.idealistaMeta.energyStatus ?? "missing"})`;

// the hand-written findings of the earlier summary are carried over
const findings = /## (?:\d+\. )?Key Findings[\s\S]*?(?=\n\d+\. \*\*Dropped|\n## |$)/.exec(readOptional(SUMMARY) ?? "")?.[0].trim();
const show = (file) => (relative(root, file).startsWith("..") ? file : relative(root, file));

const summary = `# Idealista Barcelona Benchmark Dataset — Summary

**Generated:** ${today}
**Output file:** \`${show(OUT)}\`
**Cases:** ${cases.length} (${existing.cases.length} kept from before, ${added.length} added; cap ${MAX_TOTAL})
**Train/holdout split:** ${splitNote}
${stopped ? `\n**Run stopped early:** ${stopped}\n` : ""}
## Funnel (this run)

${table(["Stage", "Count"], [
  ["Search pages scanned (candidates file)", candidateFile.scannedPages ?? "–"],
  ["Listing cards scanned (candidates file)", candidateFile.scannedCards ?? "–"],
  ["Candidates", funnel.candidates],
  ["Scraped detail pages", funnel.scraped],
  ["Already a case or dropped before", funnel.alreadyKnown],
  ["Candidates without a scraped page", funnel.notScraped],
  ["Parsed with one house number in Barcelona", funnel.parsed],
  ["Sent to verification", funnel.checked],
  ["Added unique buildings", funnel.added],
  ["Dropped", newDrops.length],
  ["Lookup errors (retried on the next run)", lookupErrors.length],
  ["Not checked (cap reached or stopped)", [...queues.values()].reduce((n, q) => n + q.length, 0)],
])}

## Districts

${table(["District", "Cases", "Added"], tally(cases.map((c) => c.idealistaMeta.district)).map(([k, n]) => [k, n, added.filter((c) => c.idealistaMeta.district === k).length]))}

## Categories

${table(["Category", "Cases"], tally(cases.map((c) => c.category)))}

## Energy data

${table(["Energy", "Cases"], tally(cases.map(energyKind)))}

## Portal pin to Cadastre building (metres)

${table(["Pins", "n", "Min", "Median", "Mean", "P90", "Max"], [pinRow("All", pins(cases)), pinRow("Added in this run", pins(added))])}

## Audit

- Duplicate ids: 0. Duplicate 14-char parcelRefs: 0. Existing cases unchanged.
- Digits in \`facts.street\`: 0 in added cases; ${oldDigits.length ? `pre-existing, left unchanged: ${oldDigits.join(", ")}` : "0 in earlier cases"}.
- Postcode or street + number leaks in added \`facts.description\`: 0.

${findings ? `${findings}\n\n` : ""}## Dropped listings

${dropped.length ? `${table(["Reason (this run)", "Count"], tally(newDrops.map((x) => x.kind)))}

${table(["ID", "Idealista address", "Drop reason"], dropped.map((x) => [x.id, x.exactAddress, x.reason]))}` : "Nothing was dropped."}
`;
writeAtomic(SUMMARY, summary);
console.log(`${cases.length} cases (${added.length} added) -> ${OUT}\nsummary -> ${SUMMARY}\nsplit: ${splitNote}`);
if (stopped) process.exitCode = 1;
