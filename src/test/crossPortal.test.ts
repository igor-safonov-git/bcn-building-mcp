// Cross-portal duplicate matching, photo fingerprints and guarded page fetching. All network stubbed.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import jpeg from "jpeg-js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { agencySimilarity, agencyTokens, comparePrice, compareArea, parseStreet, scoreMatch, matchCrossPortal, parseListingHtml, fetchListingMetadata, PortalListing } from "../crossPortal.js";
import { decodeImage, dHash, hamming, urlFingerprint, comparePhotos, printFromBytes } from "../imageHash.js";
import { urlProblem, robotsAllows, safeFetch } from "../safeFetch.js";
import { findListing } from "../findListing.js";
import { buildServer } from "../mcp.js";
import { Budget } from "../http.js";
import { install, restoreFetch, icaenRow } from "./fixtures.js";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; restoreFetch(); });

/** A deterministic test picture: diagonal bands, optionally brightened or mirrored. */
function picture(w: number, h: number, opts: { gain?: number; flip?: boolean } = {}) {
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const u = opts.flip ? 1 - x / w : x / w;
      const v = Math.min(255, Math.round((128 + 100 * Math.sin(u * 9 + (y / h) * 4)) * (opts.gain ?? 1)));
      data.set([v, v, 255 - v, 255], (y * w + x) * 4);
    }
  return { width: w, height: h, data };
}
const jpg = (p: ReturnType<typeof picture>, q = 80) => new Uint8Array(jpeg.encode({ ...p, data: Buffer.from(p.data) }, q).data);

function png(p: ReturnType<typeof picture>) {
  const chunk = (name: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    return Buffer.concat([len, Buffer.from(name), data, Buffer.alloc(4)]); // CRC is not checked by the decoder
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(p.width, 0);
  ihdr.writeUInt32BE(p.height, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const rows = Buffer.concat(Array.from({ length: p.height }, (_, y) => Buffer.concat([Buffer.from([0]), Buffer.from(p.data.subarray(y * p.width * 4, (y + 1) * p.width * 4))])));
  return new Uint8Array(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]));
}

test("dHash survives resize, recompression, brightness and PNG/JPEG, and separates different pictures", async () => {
  const a = dHash((await decodeImage(jpg(picture(320, 240))))!);
  const smaller = dHash((await decodeImage(jpg(picture(160, 120, { gain: 1.05 }), 50)))!);
  const asPng = dHash((await decodeImage(png(picture(200, 150))))!);
  const other = dHash((await decodeImage(jpg(picture(320, 240, { flip: true }))))!);
  assert.ok(hamming(a, smaller) <= 6);
  assert.ok(hamming(a, asPng) <= 6);
  assert.ok(hamming(a, other) > 20);
  assert.equal(await decodeImage(new TextEncoder().encode("<html>denied</html>")), undefined);
  assert.equal(await printFromBytes(new Uint8Array([0xff, 0xd8, 1, 2, 3])), undefined);
});

test("URL fingerprint ignores CDN host, size and query; short generic names are not used", () => {
  assert.equal(urlFingerprint("https://img1.cdn.example/a/b/12345678_xl.jpg?rule=web"), urlFingerprint("https://static.other.example/x/12345678.webp"));
  assert.equal(urlFingerprint("https://x.example/1.jpg"), undefined);
  assert.equal(urlFingerprint("https://x.example/photo-kitchen.jpg"), undefined);
  assert.equal(comparePhotos([{ urlKey: "abc12345" }], [{ urlKey: "abc12345" }]).verdict, "same");
  assert.equal(comparePhotos([], []).verdict, "unknown");
});

test("price, area, agency and street normalisation", () => {
  assert.equal(comparePrice(250000, 250000), "exact");
  assert.equal(comparePrice(249900, 250000), "rounded");
  assert.equal(comparePrice(250000, 240000), "close");
  assert.equal(comparePrice(250000, 280000), "miss");
  assert.equal(compareArea({ areaM2: 82 }, { areaM2: 83 }), "exact");
  assert.equal(compareArea({ areaM2: 98 }, { usableM2: 88 }), "close");
  assert.equal(compareArea({ areaM2: 98 }, { areaM2: 60 }), "miss");
  assert.equal(compareArea({ areaM2: 98 }, {}), undefined);
  assert.deepEqual(agencyTokens("Finques Martí Immobiliària, S.L."), ["marti"]);
  assert.equal(agencySimilarity("Inmobiliaria Martí S.L.", "MARTI Real Estate"), 1);
  assert.ok(agencySimilarity("Gotico Homes SA", "Gotic Homes") >= 0.9);
  assert.equal(agencySimilarity("Martí", "Puig"), 0);
  assert.deepEqual(parseStreet("Piso en venta en Carrer de Pallars, 120 en el Poblenou"), { street: "Carrer de Pallars", number: "120" });
  assert.deepEqual(parseStreet("Calle de Valencia, 3 habitaciones"), { street: "Calle de Valencia" });
  assert.deepEqual(parseStreet("Gran Via de les Corts Catalanes nº 600"), { street: "Gran Via de les Corts Catalanes", number: "600" });
  assert.equal(parseStreet("en una calle muy tranquila"), undefined);
});

const target: PortalListing = { priceEur: 250000, areaM2: 82, rooms: 3, bathrooms: 1, floor: "3º", agency: "Finques Martí SL" };
const dup: PortalListing = { url: "https://www.fotocasa.es/x", priceEur: 249900, areaM2: 83, rooms: 3, bathrooms: 1, floor: "tercera", agency: "Martí Immobiliària", title: "Piso en Carrer de Pallars 120" };
const unrelated: PortalListing = { url: "https://www.idealista.com/y", priceEur: 390000, areaM2: 120, rooms: 4, floor: "1", street: "Carrer de Mallorca" };

test("duplicate is high confidence and leaks the address; a different flat is low", async () => {
  const r = await matchCrossPortal(target, [unrelated, dup]);
  assert.equal(r.matches[0].index, 1);
  assert.equal(r.matches[0].level, "high");
  assert.equal(r.matches[0].portal, "fotocasa");
  assert.equal(r.matches[1].level, "low");
  assert.deepEqual([r.leakedAddress!.street, r.leakedAddress!.number], ["Carrer de Pallars", "120"]);
  assert.equal(r.addressClues.length, 1);
});

test("price + m² + rooms alone is never enough to leak; a matching photo is", async () => {
  const bare = { priceEur: 250000, areaM2: 82, rooms: 3 };
  assert.equal(scoreMatch(bare, { ...bare, street: "Carrer X" }).level, "medium");
  const h = "0f0f0f0f0f0f0f0f";
  const r = await matchCrossPortal({ ...bare, photoHashes: [h] }, [{ ...bare, street: "Carrer de Pallars", number: "5", photoHashes: [h] }]);
  assert.equal(r.matches[0].level, "high");
  assert.equal(r.leakedAddress!.address, "Carrer de Pallars 5");
});

test("confident duplicates that disagree on the address apply none; nothing new is not a leak", async () => {
  const r = await matchCrossPortal(target, [dup, { ...dup, title: "Piso en Carrer de Mallorca 9" }]);
  assert.equal(r.leakedAddress, undefined);
  assert.equal(r.addressClues.length, 2);
  assert.ok(r.warnings.some((w) => /disagree/.test(w)));
  const same = await matchCrossPortal({ ...target, street: "Carrer de Pallars 120" }, [dup]);
  assert.equal(same.addressClues.length, 0);
});

const HTML = `<html><head><title>Piso 82 m² 3 hab 250.000 €</title>
<meta property="og:title" content="Piso en Carrer de Pallars 120"><meta property="og:image" content="https://cdn.example.com/p/998877665.jpg">
<link rel="canonical" href="https://www.pisos.com/comprar/abc">
<script type="application/ld+json">{"@graph":[{"@type":"Apartment","floorSize":{"value":"82"},"numberOfRooms":3,"address":{"streetAddress":"Carrer de Pallars 120","postalCode":"08018"},"offers":{"@type":"Offer","price":"250.000","seller":{"name":"Finques Martí"}}},{"@type":"RealEstateAgent","name":"Finques Martí","address":{"streetAddress":"Calle Oficina 1"}}]}</script></head></html>`;

test("JSON-LD / OpenGraph extraction; the agency's office address is not taken as the flat's", () => {
  const l = parseListingHtml(HTML, "https://www.pisos.com/x");
  assert.equal(l.priceEur, 250000);
  assert.equal(l.areaM2, 82);
  assert.equal(l.rooms, 3);
  assert.equal(l.address, "Carrer de Pallars 120");
  assert.equal(l.agency, "Finques Martí");
  assert.equal(l.portal, "pisos.com");
  assert.equal(l.url, "https://www.pisos.com/comprar/abc");
});

test("SSRF guard and robots.txt rules", async () => {
  for (const u of ["file:///etc/passwd", "http://localhost/x", "http://127.0.0.1/", "http://169.254.169.254/latest", "http://[::1]/", "http://db.internal/", "https://user:pw@example.com/", "http://2130706433/", "https://example.com:8443/"])
    assert.ok(urlProblem(u), u);
  assert.equal(urlProblem("https://www.pisos.com/x"), undefined);
  // a redirect into a private host is refused at the second hop
  globalThis.fetch = (async () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1/admin" } })) as typeof fetch;
  assert.equal((await safeFetch("https://ok.example.com/")).reason, "invalid-url");
  const robots = "User-agent: Googlebot\nDisallow:\n\nUser-agent: *\nDisallow: /inmueble/\nAllow: /inmueble/public/\nDisallow: /*.pdf$";
  assert.equal(robotsAllows(robots, "/inmueble/1"), false);
  assert.equal(robotsAllows(robots, "/inmueble/public/1"), true);
  assert.equal(robotsAllows(robots, "/a.pdf"), false);
  assert.equal(robotsAllows("", "/x"), true);
});

test("403 / robots disallow fail cleanly with exactly one attempt", async () => {
  const calls: string[] = [];
  globalThis.fetch = (async (u: string) => {
    calls.push(String(u));
    if (String(u).endsWith("/robots.txt")) return new Response(String(u).includes("closed") ? "User-agent: *\nDisallow: /" : "", { status: 200 });
    return new Response("denied", { status: 403 });
  }) as unknown as typeof fetch;
  const a = await fetchListingMetadata("https://www.idealista.com/inmueble/1/", new Budget());
  assert.equal(a.ok, false);
  assert.match(a.reason!, /refused automated access \(HTTP 403\); not retried/);
  assert.equal(calls.length, 2);
  calls.length = 0;
  const b = await fetchListingMetadata("https://closed.example.com/p/1", new Budget());
  assert.match(b.reason!, /robots\.txt disallows/);
  assert.equal(calls.length, 1); // the page itself was never requested
});

test("opt-in metadata + photo fetch: blocked images degrade to URL fingerprint, budget is charged", async () => {
  globalThis.fetch = (async (u: string) => {
    const url = String(u);
    if (url.endsWith("/robots.txt")) return new Response("", { status: 404 });
    if (url.includes("pisos.com")) return new Response(HTML, { status: 200 });
    return new Response("no", { status: 403 });
  }) as unknown as typeof fetch;
  const budget = new Budget();
  const r = await matchCrossPortal({ priceEur: 250000, areaM2: 82, rooms: 3, photoUrls: ["https://img.example.org/998877665.jpg"] }, [{ url: "https://www.pisos.com/x" }], { budget, fetchMetadata: true, fetchPhotos: true });
  assert.equal(r.matches[0].level, "high"); // same photo file name
  assert.equal(r.leakedAddress!.address, "Carrer de Pallars 120");
  assert.ok(r.warnings.some((w) => /could not be fetched or decoded/.test(w)));
  assert.equal(budget.used, 4); // robots + page + 2 images
});

const twoNumbers = () => [
  icaenRow({ adre_a: "Carrer de PALLARS", numero: "118", referencia_cadastral: "1111111DF3811A0001AA" }),
  icaenRow({ adre_a: "Carrer de PALLARS", numero: "120", referencia_cadastral: "2222222DF3811A0001AA" }),
];
const asAddress = (rows: ReturnType<typeof twoNumbers>) => rows.map((r) => ({ ...r, adre_a: `${r.adre_a} ${r.numero}` }));

test("find_listing_building: a leaked address re-ranks the right number and can supply the missing street", async () => {
  install({ icaen: asAddress(twoNumbers()) });
  const facts = { priceEur: 250000, areaM2: 98, floor: "3", rooms: 3, crossPortalListings: [{ priceEur: 250000, areaM2: 98, floor: "3", rooms: 3, street: "Carrer de Pallars", number: "120" }] };
  const r = (await findListing(facts, 5)) as Awaited<ReturnType<typeof findListing>> & { crossPortal: { leakedAddress: { address: string } } };
  assert.equal(r.mode, "street");
  assert.equal(r.candidates[0].number, "120");
  assert.ok(r.candidates[0].reasons!.some((x) => /address matches Carrer de Pallars 120/.test(x)));
  assert.ok(r.candidates[0].probability! > 0.9);
  assert.equal(r.crossPortal.leakedAddress.address, "Carrer de Pallars 120");
  assert.ok(r.warnings.some((w) => /No location was given/.test(w)));
  assert.ok(!("crossPortalListings" in r.query));
});

test("MCP: match_cross_portal_listings and cross_portal_listings input", async () => {
  const server = buildServer();
  const client = new Client({ name: "t", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const names = (await client.listTools()).tools.map((t) => t.name);
  assert.ok(names.includes("match_cross_portal_listings"));
  const res = await client.callTool({ name: "match_cross_portal_listings", arguments: { target: { price_eur: 250000, area_m2: 82, floor: "3" }, candidates: [{ price_eur: 250000, area_m2: 82, floor: "3", street: "Carrer de Pallars", number: "1" }] } });
  const body = JSON.parse((res.content as { text: string }[])[0].text);
  assert.equal(body.matches[0].level, "high");
  assert.equal(body.subrequestsUsed, 0);
  install({ icaen: asAddress(twoNumbers()) });
  const f = await client.callTool({ name: "find_listing_building", arguments: { price_eur: 250000, area_m2: 98, floor: "3", cross_portal_listings: [{ price_eur: 250000, area_m2: 98, floor: "3", street: "Carrer de Pallars", number: "118" }] } });
  assert.equal(JSON.parse((f.content as { text: string }[])[0].text).candidates[0].number, "118");
  await client.close();
});
