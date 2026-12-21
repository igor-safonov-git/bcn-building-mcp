// Habitaclia embedded-JSON listing parser, URL validation, fetcher, cross-portal wiring and the extract_habitaclia_listing tool.
// Self-contained: the payloads are modelled on the real window.__INITIAL_PROPS__ structure; no files are read, the network is stubbed.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  isHabitacliaUrl, validateHabitacliaUrl, parseHabitacliaHtml, toPortalListing, fetchHabitacliaListing, readJsString, extractInitialProps,
  normaliseHabitacliaFloor, HABITACLIA_UA, type HabitacliaListing,
} from "../habitaclia.js";
import { parseListingHtml, matchCrossPortal, fetchListingMetadata } from "../crossPortal.js";
import { floorCode } from "../findListing.js";
import { PUBLIC_UA } from "../safeFetch.js";
import { Budget } from "../http.js";
import { buildServer } from "../mcp.js";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

// ---------- fixtures ----------
const BASE = "https://www.habitaclia.com/comprar/planta-intermedia/carrer-nou-de-sant-francesc/ciutat-vella/barcelona-capital/666f0c79-5f8a-4b44-bfdc-c4dbc95b840b/d";

type Json = Record<string, unknown>;
interface Opts {
  visibility?: string;
  street?: string | null;
  number?: string | null;
  lat?: number;
  lon?: number;
  floor?: string | null;
  energy?: "available" | "pending";
  has?: string[];
  hasNot?: string[];
  terrace?: Json;
  subtype?: string;
  year?: number | null;
  postalInLocation?: boolean;
  kind?: string;
  publisher?: Json;
}

/** A payload shaped like the real one (listing.summary / property / transaction + seo.productJsonLd). */
function payload(o: Opts = {}): Json {
  const street = o.street === undefined ? "Carrer Nou de Sant Francesc" : o.street;
  return {
    listing: {
      id: "666f0c79-5f8a-4b44-bfdc-c4dbc95b840b",
      reference: "i4190004382359",
      legacyNumericId: 4190004382359,
      kind: o.kind ?? "secondHand",
      summary: {
        title: "Piso en venta en el Gòtic – Ciutat Vella",
        description: "Luminoso piso reformado.\nCerca de la Rambla 💙 ¡Ideal!",
        location: {
          visibility: o.visibility ?? "STREET",
          municipality: "Barcelona Capital",
          district: "Ciutat Vella",
          region: "Barcelonès",
          province: "Barcelona",
          address: street === null ? {} : { streetName: street, ...(o.number === null ? {} : { streetNumber: o.number ?? "32" }) },
          coordinates: { latitude: o.lat ?? 41.378571, longitude: o.lon ?? 2.1777255 },
          displayAddressLine: street ?? undefined,
          displayZoneLine: "Ciutat Vella, Barcelona Capital",
          layers: [
            { type: "neighbourhood", value: "El Gòtic", slug: "el-gotic" },
            { type: "district", value: "Ciutat Vella", slug: "ciutat-vella" },
          ],
          ...(o.postalInLocation ? { postalCode: "08002" } : {}),
        },
        multimedia: { images: [{ type: null, url: "https://static.fotocasa.es/images/ads/a?rule=original", position: null }, { url: "https://static.fotocasa.es/images/ads/b?rule=original" }] },
        publisher: o.publisher ?? { id: "x", name: "LA INMOBILIARIA - HORTA HOUSE", tradeName: "ENTRE SUELOS", isPrivate: false, isAgent: false },
      },
      property: {
        propertyType: "flat",
        propertySubtype: o.subtype ?? "flat",
        rooms: 3,
        bathrooms: 2,
        builtSurface: 123,
        constructionYear: o.year === null ? undefined : o.year ?? 1936,
        terrace: o.terrace ?? { has: true, surface: 13 },
        floor: o.floor === undefined ? "FOURTH" : o.floor,
        features: { has: o.has ?? ["ELEVATOR", "BALCONY"], hasNot: o.hasNot ?? [] },
        orientation: "SOUTH_EAST",
        heating: "NATURAL_GAS",
        energyEfficiencyCertificate: o.energy === "pending"
          ? { status: "PENDING" }
          : { status: "AVAILABLE", data: { consumption: { label: "D", value: 91 }, emissions: { label: "E", value: 19 } } },
        dynamicFeatures: ["IS_EXTERIOR"],
      },
      transaction: { type: "buy", price: { amount: 450000, currency: null, hidden: false } },
    },
    seo: {
      canonical: BASE,
      // like the real page: postalCode is here, the street number is stripped
      productJsonLd: { "@type": ["Product", "Apartment"], url: BASE, address: { "@type": "PostalAddress", streetAddress: "Carrer Nou de Sant Francesc", postalCode: "08002", addressLocality: "Barcelona Capital" } },
    },
  };
}

/** window.__INITIAL_PROPS__ = JSON.parse("…") the way the page writes it: JS string escapes, non-ASCII as \uXXXX. */
function pageWith(p: Json, extraHead = ""): string {
  const lit = JSON.stringify(JSON.stringify(p)).replace(/[\u0080-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
  return `<!doctype html><html><head>${extraHead}<script>window.__INITIAL_CONTEXT__ = {};</script><script>window.__INITIAL_PROPS__ = JSON.parse(${lit});</script></head><body></body></html>`;
}
const page = (o: Opts = {}, head = "") => pageWith(payload(o), head);
const ok = (l: HabitacliaListing) => { assert.equal(l.ok, true, l.reason); return l; };

// ---------- parsing ----------
test("EXACT listing: street + number, pin, clues and energy from the embedded JSON", () => {
  const l = ok(parseHabitacliaHtml(page({ visibility: "EXACT", lat: 41.4025095, lon: 2.1595388 }), BASE));
  assert.equal(l.portal, "habitaclia");
  assert.equal(l.id, "666f0c79-5f8a-4b44-bfdc-c4dbc95b840b");
  assert.equal(l.reference, "i4190004382359");
  assert.equal(l.legacyNumericId, 4190004382359);
  assert.equal(l.kind, "secondHand");
  assert.equal(l.url, BASE);
  assert.deepEqual(l.address, {
    street: "Carrer Nou de Sant Francesc", number: "32", fullAddress: "Carrer Nou de Sant Francesc 32", visibility: "EXACT",
    displayAddressLine: "Carrer Nou de Sant Francesc", displayZoneLine: "Ciutat Vella, Barcelona Capital", postalCode: "08002",
    neighborhood: "El Gòtic", district: "Ciutat Vella", municipality: "Barcelona Capital", province: "Barcelona",
  });
  assert.deepEqual(l.coordinates, { lat: 41.4025095, lon: 2.1595388, decimals: 7, pinKind: "exact" });
  const c = l.clues;
  assert.equal(c.priceEur, 450000);
  assert.equal(c.areaM2, 123);
  assert.equal(c.rooms, 3);
  assert.equal(c.bathrooms, 2);
  assert.equal(c.floor, "4");
  assert.equal(c.floorRaw, "FOURTH");
  assert.equal(c.yearBuilt, 1936);
  assert.equal(c.energyRating, "D"); // the consumption label, not the emissions one
  assert.equal(c.energyKwhM2, 91);
  assert.equal(c.co2KgM2, 19);
  assert.equal(c.energyStatus, "AVAILABLE");
  assert.equal(c.hasElevator, true);
  assert.equal(c.hasTerrace, true);
  assert.equal(c.orientation, "SOUTH_EAST");
  assert.equal(c.heating, "NATURAL_GAS");
  assert.equal(c.agencyName, "ENTRE SUELOS"); // trade name over the legal name
  assert.equal(c.isPrivate, false);
  assert.equal(c.title, "Piso en venta en el Gòtic – Ciutat Vella");
  assert.equal(c.description, "Luminoso piso reformado.\nCerca de la Rambla 💙 ¡Ideal!"); // \uXXXX incl. a surrogate pair, \n
  assert.deepEqual(c.photoUrls, ["https://static.fotocasa.es/images/ads/a?rule=original", "https://static.fotocasa.es/images/ads/b?rule=original"]);
  assert.deepEqual(l.warnings, []);
  assert.deepEqual(l.identifyListingInput, {
    street: "Carrer Nou de Sant Francesc", number_from: 32, number_to: 32, lat: 41.4025095, lon: 2.1595388, pin_kind: "exact", postal_code: "08002",
    neighbourhood: "El Gòtic", area_m2: 123, floor: "4", year_built: 1936, energy_letter: "D", energy_kwh_m2: 91, co2_kg_m2: 19,
    heating_fuel: "natural gas", orientation: "SE", has_elevator: true, has_terrace: true, operation: "sale", price_eur: 450000, rooms: 3, bathrooms: 2,
    agency_name: "ENTRE SUELOS", description: "Luminoso piso reformado.\nCerca de la Rambla 💙 ¡Ideal!",
  });
});

test("STREET listing keeps street + number but is not pinned to the number or called an exact pin", () => {
  const l = ok(parseHabitacliaHtml(page({ visibility: "STREET" }), BASE));
  assert.equal(l.address.visibility, "STREET");
  assert.equal(l.address.fullAddress, "Carrer Nou de Sant Francesc 32");
  const i = l.identifyListingInput;
  assert.equal(i.street, "Carrer Nou de Sant Francesc");
  assert.ok(!("number_from" in i) && !("pin_kind" in i));
  assert.deepEqual(l.warnings, []);
});

test("ZONE listing warns that the address is approximate; a jittered (11+ decimals) pin is reported as such", () => {
  const z = ok(parseHabitacliaHtml(page({ visibility: "ZONE", lat: 41.391519322, lon: 2.142670599 }), BASE));
  assert.equal(z.address.visibility, "ZONE");
  assert.equal(z.coordinates!.decimals, 9);
  assert.equal(z.coordinates!.pinKind, "exact");
  assert.ok(z.warnings.some((w) => /ZONE.*approximate/.test(w)));
  assert.ok(!("pin_kind" in z.identifyListingInput) && !("number_from" in z.identifyListingInput));
  const j = ok(parseHabitacliaHtml(page({ visibility: "EXACT", lat: 41.40250951234, lon: 2.15953881234 }), BASE));
  assert.equal(j.coordinates!.pinKind, "jittered");
  assert.equal(j.identifyListingInput.pin_kind, "jittered");
  assert.ok(j.warnings.some((w) => /moved it/.test(w)));
});

test("missing street number: street only, with a warning, and no address number anywhere", () => {
  const l = ok(parseHabitacliaHtml(page({ number: null }), BASE));
  assert.equal(l.address.number, undefined);
  assert.equal(l.address.fullAddress, "Carrer Nou de Sant Francesc");
  assert.ok(l.warnings.some((w) => /No house number/.test(w)));
  const sn = ok(parseHabitacliaHtml(page({ number: "S/N" }), BASE));
  assert.equal(sn.address.number, undefined);
  const none = ok(parseHabitacliaHtml(page({ street: null }), BASE));
  assert.equal(none.address.street, undefined);
  assert.ok(none.warnings.some((w) => /no street name/.test(w)));
  assert.ok(!("street" in none.identifyListingInput));
});

test("energy certificate PENDING: no rating, no figures, a warning", () => {
  const l = ok(parseHabitacliaHtml(page({ energy: "pending" }), BASE));
  assert.equal(l.clues.energyStatus, "PENDING");
  assert.equal(l.clues.energyRating, undefined);
  assert.equal(l.clues.energyKwhM2, undefined);
  assert.equal(l.clues.co2KgM2, undefined);
  assert.ok(l.warnings.some((w) => /PENDING/.test(w)));
  const i = l.identifyListingInput;
  assert.ok(!("energy_letter" in i) && !("energy_kwh_m2" in i) && !("co2_kg_m2" in i));
});

test("floor enum is normalised the way findListing reads floors", () => {
  const cases: [string | null, string | undefined][] = [["FIRST", "1"], ["SECOND", "2"], ["NINTH", "9"], ["TENTH", "10"], ["GROUND", "bajo"], ["MEZZANINE", "entresuelo"], ["BASEMENT", "sótano"], [null, undefined], ["WHATEVER", undefined]];
  for (const [raw, want] of cases) assert.equal(normaliseHabitacliaFloor(raw), want, String(raw));
  assert.equal(floorCode(normaliseHabitacliaFloor("GROUND")), "0");
  assert.equal(floorCode(normaliseHabitacliaFloor("MEZZANINE")), "EN");
  assert.equal(floorCode(normaliseHabitacliaFloor("BASEMENT")), "-1");
  assert.equal(floorCode(normaliseHabitacliaFloor("NINTH")), "9");
  const l = ok(parseHabitacliaHtml(page({ floor: "NINTH", subtype: "penthouse" }), BASE));
  assert.equal(l.clues.floor, "9");
  assert.equal(l.clues.floorRaw, "NINTH");
  assert.equal(l.clues.isPenthouse, true);
  const noFloor = ok(parseHabitacliaHtml(page({ floor: null }), BASE));
  assert.equal(noFloor.clues.floor, undefined);
  assert.equal(noFloor.clues.floorRaw, undefined);
  assert.ok(ok(parseHabitacliaHtml(page({ floor: "SPACESHIP" }), BASE)).warnings.some((w) => /Unrecognised floor/.test(w)));
});

test("features: elevator from has / hasNot, terrace, duplex", () => {
  assert.equal(ok(parseHabitacliaHtml(page({ has: ["ELEVATOR"] }), BASE)).clues.hasElevator, true);
  assert.equal(ok(parseHabitacliaHtml(page({ has: [], hasNot: ["ELEVATOR", "PARQUET"] }), BASE)).clues.hasElevator, false);
  assert.equal(ok(parseHabitacliaHtml(page({ has: ["BALCONY"], hasNot: [] }), BASE)).clues.hasElevator, undefined);
  assert.equal(ok(parseHabitacliaHtml(page({ terrace: { has: false } }), BASE)).clues.hasTerrace, false);
  assert.equal(ok(parseHabitacliaHtml(page({ terrace: { has: false, surface: 4 } }), BASE)).clues.hasTerrace, undefined, "has:false with a surface is contradictory");
  assert.equal(ok(parseHabitacliaHtml(page({ terrace: {}, has: ["TERRACE"] }), BASE)).clues.hasTerrace, true);
  const d = ok(parseHabitacliaHtml(page({ subtype: "duplex" }), BASE));
  assert.equal(d.clues.isDuplex, true);
  assert.equal(d.identifyListingInput.is_duplex, true);
  assert.equal(ok(parseHabitacliaHtml(page(), BASE)).clues.isDuplex, undefined);
});

test("new developments (kind: typology) are flagged; a missing year stays missing", () => {
  const l = ok(parseHabitacliaHtml(page({ kind: "typology", year: null }), BASE));
  assert.equal(l.clues.isNewBuild, true);
  assert.equal(l.clues.yearBuilt, undefined);
  assert.equal(l.identifyListingInput.new_build, true);
  assert.equal(ok(parseHabitacliaHtml(page(), BASE)).clues.isNewBuild, undefined);
});

test("postal code: seo.productJsonLd first, then location.postalCode, then the page's JSON-LD", () => {
  const p = payload();
  assert.equal(ok(parseHabitacliaHtml(pageWith(p), BASE)).address.postalCode, "08002");
  const noSeo = payload({ postalInLocation: true });
  delete noSeo.seo;
  assert.equal(ok(parseHabitacliaHtml(pageWith(noSeo), BASE)).address.postalCode, "08002");
  const none = payload();
  delete none.seo;
  const ld = `<script type="application/ld+json">{"@type":"Product","address":{"postalCode":"08003"}}</script>`;
  assert.equal(ok(parseHabitacliaHtml(pageWith(none, ld), BASE)).address.postalCode, "08003");
  assert.equal(ok(parseHabitacliaHtml(pageWith(none), BASE)).address.postalCode, undefined);
});

test("wrapper variants: JS string escapes, a bare JSON object, a quoted JSON string, a varying wrapper", () => {
  // \xHH, \', \/ and \u{…} escapes the JSON grammar does not have
  assert.deepEqual(readJsString(String.raw`"a\x41\'b\/\u{1F499}\u00e0\n" tail`, 0), { value: "aA'b/💙à\n", end: String.raw`"a\x41\'b\/\u{1F499}\u00e0\n"`.length });
  assert.equal(readJsString('"unterminated', 0), undefined);
  assert.equal(readJsString("'a\\\nb'", 0)!.value, "ab", "line continuation");

  const p = payload();
  const direct = `<script>window.__INITIAL_PROPS__ = ${JSON.stringify(p)};</script>`;
  assert.equal(ok(parseHabitacliaHtml(direct, BASE)).address.number, "32");
  const braces = payload();
  (braces.listing as Json).summary = { ...((braces.listing as Json).summary as Json), title: 'curly } "quoted" { text' };
  assert.equal(ok(parseHabitacliaHtml(`<script>window.__INITIAL_PROPS__={"x":1}</script><script>window.__INITIAL_PROPS__ = ${JSON.stringify(braces)}</script>`, BASE)).clues.title, 'curly } "quoted" { text');
  const quoted = `<script>window.__INITIAL_PROPS__ = ${JSON.stringify(JSON.stringify(p))};</script>`;
  assert.equal(ok(parseHabitacliaHtml(quoted, BASE)).address.street, "Carrer Nou de Sant Francesc");
  const lit = JSON.stringify(JSON.stringify(p));
  const odd = `<script>var boot = {}; window.__INITIAL_PROPS__ = window.hydrate(JSON.parse(${lit}));</script>`; // not "= JSON.parse(": fallback finds the literal
  assert.equal(ok(parseHabitacliaHtml(odd, BASE)).address.number, "32");
  assert.equal(extractInitialProps("<html>nothing</html>"), undefined);
  assert.equal(extractInitialProps('<script>window.__INITIAL_PROPS__ = JSON.parse("{broken");</script>'), undefined);
});

test("search-results and non-listing pages return ok:false with a clear reason", () => {
  const results = pageWith({ initialSearchResultsPage: { items: [{ id: "1" }] }, seo: {} });
  const r = parseHabitacliaHtml(results, "https://www.habitaclia.com/comprar-viviendas-en-barcelona/listaviviendas.htm");
  assert.equal(r.ok, false);
  assert.match(r.reason!, /search-results page/);
  assert.deepEqual(r.warnings, [r.reason]);
  assert.deepEqual(r.address, {});
  assert.deepEqual(r.identifyListingInput, {});
  const other = parseHabitacliaHtml(pageWith({ foo: 1 }), BASE);
  assert.equal(other.ok, false);
  assert.match(other.reason!, /without a listing/);
  const plain = parseHabitacliaHtml("<html><body>hello</body></html>", BASE);
  assert.equal(plain.ok, false);
  assert.match(plain.reason!, /No window\.__INITIAL_PROPS__/);
  assert.equal(parseHabitacliaHtml("", undefined).ok, false);
});

test("toPortalListing maps the parsed page to a PortalListing", () => {
  const l = toPortalListing(ok(parseHabitacliaHtml(page({ visibility: "EXACT" }), BASE)));
  assert.deepEqual(l, {
    id: "666f0c79-5f8a-4b44-bfdc-c4dbc95b840b", portal: "habitaclia", url: BASE, title: "Piso en venta en el Gòtic – Ciutat Vella",
    description: "Luminoso piso reformado.\nCerca de la Rambla 💙 ¡Ideal!", priceEur: 450000, areaM2: 123, rooms: 3, bathrooms: 2, floor: "4",
    agency: "ENTRE SUELOS", street: "Carrer Nou de Sant Francesc", number: "32", address: "Carrer Nou de Sant Francesc 32", postalCode: "08002",
    lat: 41.378571, lon: 2.1777255, yearBuilt: 1936, energyLetter: "D", energyKwhM2: 91, co2KgM2: 19,
    photoUrls: ["https://static.fotocasa.es/images/ads/a?rule=original", "https://static.fotocasa.es/images/ads/b?rule=original"],
  });
});

// ---------- URL validation ----------
test("only https habitaclia.com / *.habitaclia.com URLs are accepted", () => {
  for (const good of [BASE, "https://habitaclia.com/x", "https://www.habitaclia.com:443/x", "https://WWW.HABITACLIA.COM./x", "https://m.habitaclia.com/i1.htm"]) assert.equal(isHabitacliaUrl(good), true, good);
  const bad: [unknown, RegExp][] = [
    ["http://www.habitaclia.com/x", /https/],
    ["https://evil-habitaclia.com/x", /not a habitaclia/],
    ["https://habitaclia.com.evil.com/x", /not a habitaclia/],
    ["https://www.habitaclia.com@evil.com/x", /not a habitaclia|credentials/],
    ["https://user:pw@www.habitaclia.com/x", /credentials/],
    ["https://www.habitaclia.com:8443/x", /port/],
    ["https://127.0.0.1/x", /IP/],
    ["https://[::1]/x", /IP/],
    ["https://2130706433/x", /IP/],
    ["https://localhost/x", /not a habitaclia/],
    ["ftp://www.habitaclia.com/x", /https/],
    ["not a url", /not a URL/],
    ["", /not a URL/],
    [undefined, /not a URL/],
  ];
  for (const [url, why] of bad) {
    const v = validateHabitacliaUrl(url);
    assert.equal(v.ok, false, String(url));
    assert.match((v as { reason: string }).reason, why, String(url));
    assert.equal(isHabitacliaUrl(url), false);
  }
  assert.deepEqual(validateHabitacliaUrl(" https://www.habitaclia.com/x "), { ok: true, url: "https://www.habitaclia.com/x" });
});

// ---------- fetching ----------
type Call = { url: string; ua?: string; accept?: string; lang?: string };
function stub(handler: (url: string, n: number) => Response, calls: Call[] = []) {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const h = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url: String(input), ua: h["User-Agent"], accept: h.Accept, lang: h["Accept-Language"] });
    return handler(String(input), calls.length);
  }) as typeof fetch;
  return calls;
}
const ROBOTS = "User-agent: *\nDisallow: /hab_usuarios/ajax/*\nDisallow: /*from=\nAllow: /robots.txt\n";
const html200 = (html: string) => new Response(html, { status: 200, headers: { "content-type": "text/html" } });

test("fetchHabitacliaListing: browser headers, robots.txt first, budget charged, parsed", async () => {
  const calls = stub((u) => (u.endsWith("/robots.txt") ? new Response(ROBOTS) : html200(page({ visibility: "EXACT" }))));
  const budget = new Budget();
  const r = await fetchHabitacliaListing(BASE, { budget });
  assert.equal(r.ok, true);
  assert.equal(r.listing!.address.fullAddress, "Carrer Nou de Sant Francesc 32");
  assert.deepEqual(calls.map((c) => c.url), ["https://www.habitaclia.com/robots.txt", BASE]);
  for (const c of calls) {
    assert.equal(c.ua, HABITACLIA_UA);
    assert.match(c.ua!, /^Mozilla\/5\.0 \(Macintosh; Intel Mac OS X 10_15_7\) .* Chrome\/131\.0\.0\.0 Safari\/537\.36$/);
    assert.ok(c.accept && c.lang);
  }
  assert.equal(budget.used, 2);
});

test("fetchHabitacliaListing: 403 is final (one attempt), robots disallow / bad URL / non-listing / bot check are reported", async () => {
  const calls = stub((u) => (u.endsWith("/robots.txt") ? new Response("") : new Response("denied", { status: 403 })));
  const blocked = await fetchHabitacliaListing(BASE);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, "blocked");
  assert.match(blocked.detail!, /refused automated access \(HTTP 403\); not retried/);
  assert.equal(calls.length, 2, "robots.txt + exactly one page request");

  stub((u) => (u.endsWith("/robots.txt") ? new Response("User-agent: *\nDisallow: /comprar/") : html200("x")));
  const disallowed = await fetchHabitacliaListing(BASE);
  assert.equal(disallowed.reason, "robots");

  const calls2 = stub(() => html200("x"));
  const evil = await fetchHabitacliaListing("https://evil-habitaclia.com/x");
  assert.equal(evil.reason, "invalid-url");
  assert.equal(calls2.length, 0, "nothing is requested for an invalid URL");

  stub((u) => (u.endsWith("/robots.txt") ? new Response("", { status: 404 }) : html200(pageWith({ initialSearchResultsPage: {} }))));
  const search = await fetchHabitacliaListing("https://www.habitaclia.com/comprar-viviendas-en-barcelona/listaviviendas.htm");
  assert.equal(search.ok, false);
  assert.equal(search.reason, "not-listing");
  assert.match(search.detail!, /search-results/);

  stub((u) => (u.endsWith("/robots.txt") ? new Response("") : html200('<html><iframe src="https://geo.captcha-delivery.com/x"></iframe></html>')));
  const bot = await fetchHabitacliaListing(BASE);
  assert.equal(bot.reason, "blocked");
  assert.match(bot.detail!, /bot-check/);

  stub(() => new Response("", { status: 503 }));
  assert.equal((await fetchHabitacliaListing(BASE, { checkRobots: false })).reason, "error");
});

test("fetchHabitacliaListing: every redirect hop is validated and at most 3 are followed", async () => {
  const calls = stub((u) => (u.includes("/robots.txt") ? new Response("") : new Response(null, { status: 302, headers: { location: "https://evil.example.com/steal" } })));
  const r = await fetchHabitacliaListing(BASE);
  assert.equal(r.ok, false);
  assert.equal(r.reason, "invalid-url");
  assert.ok(!calls.some((c) => c.url.includes("evil.example.com")), "the foreign host is never requested");

  let n = 0;
  const calls2 = stub(() => new Response(null, { status: 301, headers: { location: `https://www.habitaclia.com/hop${++n}` } }));
  const loop = await fetchHabitacliaListing(BASE, { checkRobots: false });
  assert.equal(loop.reason, "error");
  assert.match(loop.detail!, /redirects/);
  assert.equal(calls2.length, 4, "the page + 3 redirects");

  const calls3 = stub((u) => (u.endsWith("/final") ? html200(page()) : new Response(null, { status: 302, headers: { location: "/final" } })));
  const good = await fetchHabitacliaListing(BASE, { checkRobots: false });
  assert.equal(good.ok, true);
  assert.equal(good.finalUrl, "https://www.habitaclia.com/final");
  assert.equal(calls3.length, 2);
  // http:// downgrade on a hop is refused
  stub(() => new Response(null, { status: 302, headers: { location: "http://www.habitaclia.com/x" } }));
  assert.equal((await fetchHabitacliaListing(BASE, { checkRobots: false })).reason, "invalid-url");
});

test("fetchHabitacliaListing: timeout and size cap", async () => {
  globalThis.fetch = ((_u: string, init?: RequestInit) => new Promise((_res, rej) => init!.signal!.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" }))))) as typeof fetch;
  const t = await fetchHabitacliaListing(BASE, { checkRobots: false, timeoutMs: 20 });
  assert.equal(t.reason, "error");
  assert.match(t.detail!, /timed out/);
  stub(() => new Response("x".repeat(5000), { status: 200 }));
  const big = await fetchHabitacliaListing(BASE, { checkRobots: false, maxBytes: 1000 });
  assert.equal(big.reason, "too-large");
});

test("an exhausted budget stops the fetch cleanly", async () => {
  stub(() => html200(page()));
  const budget = new Budget(1);
  const r = await fetchHabitacliaListing(BASE, { budget }); // robots.txt takes the only unit
  assert.equal(r.ok, false);
  assert.equal(r.reason, "budget");
});

// ---------- cross-portal wiring ----------
test("parseListingHtml: the embedded JSON beats JSON-LD, which strips the street number", () => {
  const ld = JSON.stringify({
    "@context": "https://schema.org", "@type": ["Product", "Apartment"], name: "Piso", url: BASE,
    address: { "@type": "PostalAddress", streetAddress: "Carrer Nou de Sant Francesc", postalCode: "08002" },
    floorSize: { value: 120 }, numberOfBedrooms: 9, offers: { price: 111111 },
  });
  const html = page({ visibility: "STREET" }, `<script type="application/ld+json">${ld}</script><meta property="og:title" content="Piso 99 m2 en venta 100.000 €">`);
  const l = parseListingHtml(html, BASE);
  assert.equal(l.street, "Carrer Nou de Sant Francesc");
  assert.equal(l.number, "32");
  assert.equal(l.address, "Carrer Nou de Sant Francesc 32");
  assert.equal(l.postalCode, "08002");
  assert.equal(l.lat, 41.378571);
  assert.equal(l.lon, 2.1777255);
  assert.equal(l.yearBuilt, 1936);
  assert.equal(l.energyLetter, "D");
  assert.equal(l.energyKwhM2, 91);
  assert.equal(l.co2KgM2, 19);
  assert.equal(l.priceEur, 450000, "not the JSON-LD / OpenGraph figures");
  assert.equal(l.areaM2, 123);
  assert.equal(l.rooms, 3);
  assert.equal(l.portal, "habitaclia");
  // JSON-LD still fills what the embedded JSON lacks
  const sparse = payload();
  delete ((sparse.listing as Json).property as Json).builtSurface;
  const l2 = parseListingHtml(pageWith(sparse, `<script type="application/ld+json">${ld}</script>`), BASE);
  assert.equal(l2.areaM2, 120);
  assert.equal(l2.number, "32");
  // a page that is not Habitaclia's keeps the old behaviour
  const plain = parseListingHtml(`<html><head><meta property="og:title" content="Piso 80 m2 en venta 250.000 €"></head></html>`, "https://www.pisos.com/x");
  assert.equal(plain.priceEur, 250000);
  assert.equal(plain.number, undefined);
  // Habitaclia JSON recognised even when the URL is a mirror / unknown
  assert.equal(parseListingHtml(page(), "https://example.com/copy").number, "32");
});

const full = (o: Opts = {}) => page({ visibility: "EXACT", ...o });
const stubSite = (html: string, calls: Call[] = []) => stub((u) => (u.endsWith("/robots.txt") ? new Response(ROBOTS) : html200(html)), calls);

test("fetchListingMetadata reads a Habitaclia page with the browser User-Agent, after robots.txt", async () => {
  const calls = stubSite(full());
  const budget = new Budget();
  const m = await fetchListingMetadata(BASE, budget);
  assert.equal(m.ok, true);
  assert.equal(m.listing!.address, "Carrer Nou de Sant Francesc 32");
  assert.equal(m.listing!.yearBuilt, 1936);
  assert.equal(calls.length, 2);
  assert.ok(calls.every((c) => c.ua === HABITACLIA_UA));
  assert.notEqual(HABITACLIA_UA, PUBLIC_UA);
  assert.equal(budget.used, 2);

  stub((u) => (u.endsWith("/robots.txt") ? new Response("User-agent: *\nDisallow: /comprar/") : html200("x")));
  const closed = await fetchListingMetadata(BASE, new Budget());
  assert.equal(closed.ok, false);
  assert.match(closed.reason!, /robots\.txt disallows/);

  stub((u) => (u.endsWith("/robots.txt") ? new Response("", { status: 403 }) : html200("x")));
  assert.match((await fetchListingMetadata(BASE, new Budget())).reason!, /refused or failed to serve robots\.txt/);

  stub((u) => (u.endsWith("/robots.txt") ? new Response("") : new Response("no", { status: 403 })));
  const blocked = await fetchListingMetadata(BASE, new Budget());
  assert.equal(blocked.ok, false);
  assert.match(blocked.reason!, /refused automated access \(HTTP 403\); not retried/);
});

test("matchCrossPortal fetchMetadata: a Habitaclia candidate with price + area but no house number is fetched, and its number flows into the merge", async () => {
  const calls = stubSite(full());
  const budget = new Budget();
  const target = { priceEur: 450000, areaM2: 123, rooms: 3, floor: "4", street: "Carrer Nou de Sant Francesc", agency: "Entre Suelos" };
  const cand = { url: BASE, priceEur: 450000, areaM2: 123 }; // price + area present: the old "thin" test would have skipped it
  const r = await matchCrossPortal(target, [cand], { budget, fetchMetadata: true });
  assert.equal(calls.length, 2, "robots.txt + the page");
  assert.equal(budget.used, 2);
  assert.equal(r.matches[0].level, "high");
  assert.equal(r.matches[0].portal, "habitaclia");
  assert.equal(r.leakedAddress!.address, "Carrer Nou de Sant Francesc 32");
  assert.equal(r.leakedAddress!.postalCode, "08002");
  const m = r.mergedClues!;
  assert.equal(m.filled.number, "32");
  assert.equal(m.filled.address, "Carrer Nou de Sant Francesc 32");
  assert.equal(m.filled.yearBuilt, 1936);
  assert.equal(m.filled.energyLetter, "D");
  assert.equal(m.filled.energyKwhM2, 91);
  assert.equal(m.filled.co2KgM2, 19);
  assert.equal(m.filled.postalCode, "08002");
  assert.equal(m.provenance.number, "habitaclia");
  assert.deepEqual(m.conflicts, []);
});

test("matchCrossPortal fetchMetadata: only Habitaclia candidates that miss a clue are fetched", async () => {
  // complete Habitaclia candidate, and a non-Habitaclia candidate with price + area: no requests at all
  const calls = stubSite(full());
  const complete = { url: BASE, priceEur: 450000, areaM2: 123, street: "Carrer Nou de Sant Francesc", number: "32", lat: 41.4, lon: 2.1, yearBuilt: 1936, energyLetter: "D" };
  const other = { url: "https://www.idealista.com/inmueble/1/", priceEur: 450000, areaM2: 123 };
  await matchCrossPortal({ priceEur: 450000, areaM2: 123 }, [complete, other], { fetchMetadata: true });
  assert.equal(calls.length, 0);
  // each missing clue triggers the fetch on its own; without fetchMetadata nothing is read
  for (const drop of ["number", "street", "lat", "lon", "yearBuilt", "energyLetter"] as const) {
    const c = stubSite(full());
    await matchCrossPortal({ priceEur: 450000, areaM2: 123 }, [{ ...complete, [drop]: undefined }], { fetchMetadata: true });
    assert.equal(c.length, 2, `missing ${drop}`);
  }
  const off = stubSite(full());
  await matchCrossPortal({ priceEur: 450000, areaM2: 123 }, [{ url: BASE, priceEur: 450000, areaM2: 123 }], {});
  assert.equal(off.length, 0);
  // a failed fetch is a warning, never an error
  stub((u) => (u.endsWith("/robots.txt") ? new Response("") : new Response("no", { status: 403 })));
  const r = await matchCrossPortal({ priceEur: 450000, areaM2: 123 }, [{ url: BASE, priceEur: 450000, areaM2: 123 }], { fetchMetadata: true });
  assert.ok(r.warnings.some((w) => /Metadata not read for .*habitaclia.*403/.test(w)));
});

test("the target itself may be a thin Habitaclia URL", async () => {
  stubSite(full());
  const r = await matchCrossPortal({ url: BASE, priceEur: 450000, areaM2: 123 }, [{ priceEur: 450000, areaM2: 123, rooms: 3, street: "Carrer Nou de Sant Francesc", number: "32", floor: "4" }], { fetchMetadata: true });
  assert.equal(r.matches[0].agreements.some((a) => /^number 32/.test(a)), true, "the fetched number was compared with the candidate's");
});

// ---------- MCP tool ----------
async function connect() {
  const server = buildServer();
  const client = new Client({ name: "t", version: "1" });
  const [x, y] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(x), client.connect(y)]);
  return client;
}
const body = (res: unknown) => JSON.parse((res as { content: { text: string }[] }).content[0].text);

test("MCP extract_habitaclia_listing: html in, structured JSON out", async () => {
  const client = await connect();
  const tools = (await client.listTools()).tools.map((t) => t.name);
  assert.ok(tools.includes("extract_habitaclia_listing"));
  const res = body(await client.callTool({ name: "extract_habitaclia_listing", arguments: { html: full(), url: BASE } }));
  assert.equal(res.ok, true);
  assert.equal(res.url, BASE);
  assert.deepEqual(res.listing, { portal: "habitaclia", id: "666f0c79-5f8a-4b44-bfdc-c4dbc95b840b", reference: "i4190004382359", legacy_numeric_id: 4190004382359, kind: "secondHand" });
  assert.equal(res.address.street, "Carrer Nou de Sant Francesc");
  assert.equal(res.address.number, "32");
  assert.equal(res.address.full_address, "Carrer Nou de Sant Francesc 32");
  assert.equal(res.address.visibility, "EXACT");
  assert.equal(res.address.postal_code, "08002");
  assert.equal(res.address.neighborhood, "El Gòtic");
  assert.equal(res.address.district, "Ciutat Vella");
  assert.equal(res.address.municipality, "Barcelona Capital");
  assert.deepEqual(res.coordinates, { lat: 41.378571, lon: 2.1777255, decimals: 7, pin_kind: "exact" });
  assert.equal(res.clues.yearBuilt, 1936);
  assert.equal(res.clues.energyRating, "D");
  assert.equal(res.identify_listing_input.street, "Carrer Nou de Sant Francesc");
  assert.deepEqual(res.warnings, []);

  // a search-results page
  const search = body(await client.callTool({ name: "extract_habitaclia_listing", arguments: { html: pageWith({ initialSearchResultsPage: {} }) } }));
  assert.equal(search.ok, false);
  assert.match(search.reason, /search-results/);
  assert.deepEqual(search.identify_listing_input, {});
  assert.equal(search.coordinates, null);

  // a foreign URL next to the html is ignored with a warning
  const foreign = body(await client.callTool({ name: "extract_habitaclia_listing", arguments: { html: full(), url: "https://evil.example.com/x" } }));
  assert.equal(foreign.ok, true);
  assert.match(foreign.warnings[0], /url ignored/);
  assert.notEqual(foreign.url, "https://evil.example.com/x");

  // neither url nor html
  const none = (await client.callTool({ name: "extract_habitaclia_listing", arguments: {} })) as { isError?: boolean; content: { text: string }[] };
  assert.equal(none.isError, true);
  assert.match(none.content[0].text, /url.*html/);
  await client.close();
});

test("MCP extract_habitaclia_listing: url mode fetches with browser headers; unsafe and blocked URLs fail cleanly", async () => {
  const client = await connect();
  const calls = stubSite(full({ number: "40" }));
  const res = body(await client.callTool({ name: "extract_habitaclia_listing", arguments: { url: BASE } }));
  assert.equal(res.ok, true);
  assert.equal(res.address.number, "40");
  assert.equal(res.subrequestsUsed, 2);
  assert.ok(calls.every((c) => c.ua === HABITACLIA_UA));

  const before = calls.length;
  const evil = body(await client.callTool({ name: "extract_habitaclia_listing", arguments: { url: "https://evil-habitaclia.com/x" } }));
  assert.equal(evil.ok, false);
  assert.equal(evil.failure, "invalid-url");
  const ip = body(await client.callTool({ name: "extract_habitaclia_listing", arguments: { url: "https://127.0.0.1/x" } }));
  assert.equal(ip.ok, false);
  assert.equal(calls.length, before, "no request was made for unsafe URLs");

  stub((u) => (u.endsWith("/robots.txt") ? new Response("") : new Response("denied", { status: 403 })));
  const blocked = body(await client.callTool({ name: "extract_habitaclia_listing", arguments: { url: BASE } }));
  assert.equal(blocked.ok, false);
  assert.equal(blocked.failure, "blocked");
  assert.equal(blocked.status, 403);
  await client.close();
});

test("MCP: identify_listing_input is accepted as-is by find_listing_building", async () => {
  const client = await connect();
  const parsed = body(await client.callTool({ name: "extract_habitaclia_listing", arguments: { html: full(), url: BASE } }));
  globalThis.fetch = (async () => new Response("gone", { status: 404 })) as typeof fetch; // no data: only the argument schema is under test
  const res = (await client.callTool({ name: "find_listing_building", arguments: parsed.identify_listing_input })) as { isError?: boolean; content: { text: string }[] };
  assert.ok(!/invalid|validation|expected/i.test(res.content[0].text.slice(0, 300)), res.content[0].text.slice(0, 300));
  await client.close();
});
