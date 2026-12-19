// Regressions for the four fixes from the blind address-identification test: exclude_refs sweeping, placeholder /
// unmatched energy figures, the ±5-year build-year window and narrowing by places named in the description.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { Budget } from "../http.js";
import { findListing, yearPoints, normaliseRefs, YEAR_EXACT_POINTS } from "../findListing.js";
import { yearTier, roughParcel } from "../listingRadius.js";
import { detectPlaceholderEnergy } from "../energy.js";
import { extractStreets } from "../spatialLikelihood.js";
import { setTransitData } from "../poi.js";
import { buildServer } from "../mcp.js";
import { install, restoreFetch, world, callsTo, icaenRow, feature, gml, dnprc, flatsTo } from "./fixtures.js";

afterEach(() => { restoreFetch(); setTransitData([]); });

const PIN = { lat: 41.4, lon: 2.1 };
const north = (m: number) => PIN.lat + m / 111_320;
const ref = (i: number) => `50000${String(i).padStart(2, "0")}DF3850A`;
/** `parcels` = [metres north of the pin, build year] */
const block = (parcels: [number, number][]) => ({
  bu: gml(...parcels.map(([m, y], i) => feature(ref(i), north(m), PIN.lon, y))),
  dnprc: Object.fromEntries(parcels.map((_, i) => [ref(i), dnprc(ref(i), "HUELVA", String(i + 1), flatsTo(6, 98))])),
});
const unitCalls = () => world.calls.filter((u) => u.includes("Consulta_DNPRC")).map((u) => new URL(u).searchParams.get("RefCat")!);
type Result = Awaited<ReturnType<typeof findListing>> & {
  pagination: { examinedRefs: string[]; excludedRefsCount: number; nextExcludeRefs: string[]; remaining: number; hasMore: boolean };
  coverage: { totalInRadius: number; filtered: number; excluded: number; examined: number; remaining: number; complete: boolean };
  searchNarrowing?: { anchors: { name: string; type: string; radiusM: number }[]; parcelsBefore: number; parcelsAfter: number; fallback: boolean };
  ignoredEnergy?: { energy_kwh_m2?: number; co2_kg_m2?: number; reason: string };
};
const run = async (...a: Parameters<typeof findListing>) => (await findListing(...a)) as Result;

// ---------- 1. exclude_refs ----------
test("normaliseRefs trims, upper-cases, cuts to 14 characters, de-duplicates and drops junk", () => {
  assert.deepEqual(normaliseRefs([" 5000000df3850a0001xy ", "5000000DF3850A", "nope", ""]), ["5000000DF3850A"]);
});

test("exclude_refs: successive calls sweep new parcels until hasMore is false", async () => {
  install(block(Array.from({ length: 9 }, (_, i) => [10 + i * 10, 1965])));
  const facts = { ...PIN, yearBuilt: 1965 };
  const seen: string[] = [];
  let exclude: string[] = [];
  for (let call = 0; call < 5; call++) {
    install(block(Array.from({ length: 9 }, (_, i) => [10 + i * 10, 1965])));
    const r = await run({ ...facts, excludeRefs: exclude }, 30, 5, new Budget(8));
    const p = r.pagination, c = r.coverage;
    assert.deepEqual(unitCalls().sort(), [...p.examinedRefs].sort());
    assert.ok(p.examinedRefs.length > 0 && !p.examinedRefs.some((x) => seen.includes(x)), "only new parcels");
    assert.equal(p.excludedRefsCount, seen.length);
    assert.equal(c.excluded, seen.length);
    assert.equal(c.totalInRadius, 9);
    assert.equal(c.filtered + c.excluded, 9);
    assert.equal(c.examined + c.remaining, c.filtered);
    assert.equal(p.remaining, c.remaining);
    assert.equal(p.hasMore, p.remaining > 0);
    assert.equal(c.complete, !p.hasMore);
    assert.ok(!r.candidates.some((b) => seen.includes(b.parcelRef!)), "skipped parcels are not returned");
    seen.push(...p.examinedRefs);
    assert.deepEqual(p.nextExcludeRefs, seen);
    exclude = p.nextExcludeRefs;
    if (!p.hasMore) break;
  }
  assert.equal(seen.length, 9);
});

test("exclude_refs also removes ICAEN-backed parcels, accepting 20-character lower-case refs", async () => {
  install({ ...block([[10, 1965], [20, 1965]]), icaen: [icaenRow({ referencia_cadastral: `${ref(0)}0001AA`, latitud: north(10), longitud: PIN.lon })] });
  const r = await run({ ...PIN, excludeRefs: [`${ref(0)}0001aa`.toLowerCase()] }, 10);
  assert.deepEqual(r.candidates.map((b) => b.parcelRef), [ref(1)]);
  assert.deepEqual(unitCalls(), [ref(1)]);
});

test("the MCP tool declares exclude_refs, passes it through, and street searches say it is ignored", async () => {
  install(block([[10, 1965], [20, 1965]]));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await buildServer().connect(a);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(b);
  const tool = (await client.listTools()).tools.find((t) => t.name === "find_listing_building")!;
  assert.match((tool.inputSchema.properties as Record<string, { description: string }>).exclude_refs.description, /nextExcludeRefs/);
  const res = await client.callTool({ name: "find_listing_building", arguments: { ...PIN, exclude_refs: [ref(0)] } });
  const out = JSON.parse((res.content as { text: string }[])[0].text) as Result;
  assert.equal(out.pagination.excludedRefsCount, 1);
  install({});
  const street = await run({ street: "Huelva", excludeRefs: [ref(0)] }, 10);
  assert.ok(street.warnings.some((w) => /exclude_refs only applies/.test(w)));
});

// ---------- 2. energy figures ----------
test("detectPlaceholderEnergy: known pairs, sentinels and non-positive values; real figures pass", () => {
  for (const [e, c] of [[999, 99], [999, 999], [999.9, 99.9], [9999, 999], [500, 75], [100, 100], [0, 0], [1, 1], [99, 99], [999, 0], [-1, -1]]) {
    const d = detectPlaceholderEnergy(e, c)!;
    assert.deepEqual([d.energy_kwh_m2, d.co2_kg_m2], [e, c], `${e}/${c}`);
  }
  assert.equal(detectPlaceholderEnergy(999, undefined)!.energy_kwh_m2, 999);
  // only the dummy side is dropped
  assert.deepEqual(Object.keys(detectPlaceholderEnergy(145, 0)!).sort(), ["co2_kg_m2", "reason"]);
  for (const [e, c] of [[145, 30], [500, 90], [100, 20], [99, undefined], [undefined, undefined], [1000, 210], [undefined, 75]])
    assert.equal(detectPlaceholderEnergy(e, c), undefined, `${e}/${c}`);
});

const certAt = (i: number, m: number, extra: Record<string, string | number> = {}) =>
  icaenRow({ referencia_cadastral: `${ref(i)}0001AA`, numero: String(i + 1), latitud: north(m), longitud: PIN.lon, ...extra });
const scores = (r: Result) => r.candidates.map((b) => [b.parcelRef, b.bestScore]);

test("placeholder figures: ignored in a radius search, same ranking as without them, no value query", async () => {
  const w = () => install({ ...block([[10, 1965], [20, 1990]]), icaen: [certAt(0, 10), certAt(1, 20)] });
  w();
  const plain = await run({ ...PIN, floor: "3" }, 10);
  w();
  const r = await run({ ...PIN, floor: "3", energyKwhM2: 999, co2KgM2: 99 }, 10);
  assert.deepEqual(scores(r), scores(plain));
  assert.equal(r.ignoredEnergy!.energy_kwh_m2, 999);
  assert.equal(r.ignoredEnergy!.co2_kg_m2, 99);
  assert.ok(r.warnings.some((x) => /Placeholder energy ignored/.test(x)));
  assert.ok(!world.icaenUrls.some((u) => /energia_prim_ria_no_renovable between/.test(u)));
});

test("placeholder figures alone: nothing is searched and no request is spent", async () => {
  install({});
  const r = await run({ energyKwhM2: 100, co2KgM2: 100 }, 10);
  assert.equal(r.candidates.length, 0);
  assert.equal(world.calls.length, 0);
  assert.ok(r.warnings.some((x) => /No ICAEN certificate matched.*not searched/.test(x)));
});

/** ICAEN that finds nothing for a value query but returns `rows` for everything else. */
function noValueMatches(rows: Record<string, string>[], parcels: [number, number][]) {
  install({ ...block(parcels), icaen: rows });
  const stub = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = decodeURIComponent(String(input).replace(/\+/g, " "));
    if (/energia_prim_ria_no_renovable between/.test(url)) { world.calls.push(String(input)); world.icaenUrls.push(url); return new Response("[]"); }
    return stub(input);
  }) as typeof fetch;
}

test("figures no certificate in town has are ignored before radius scoring", async () => {
  const w = () => noValueMatches([certAt(0, 10), certAt(1, 20)], [[10, 1965], [20, 1990]]);
  w();
  const plain = await run({ ...PIN, floor: "3" }, 10);
  w();
  const r = await run({ ...PIN, floor: "3", energyKwhM2: 321, co2KgM2: 64 }, 10);
  assert.deepEqual(scores(r), scores(plain));
  assert.ok(!r.candidates.some((b) => b.signals?.kwh || b.signals?.co2));
  assert.deepEqual([r.ignoredEnergy!.energy_kwh_m2, r.ignoredEnergy!.co2_kg_m2], [321, 64]);
  assert.ok(r.warnings.some((x) => /No ICAEN certificate matched.*321.*anywhere in Barcelona.*ignored/.test(x)));
});

test("figures matched by a certificate nearby are kept without an extra query; matches elsewhere in town keep them too", async () => {
  install({ ...block([[10, 1965]]), icaen: [certAt(0, 10)] });
  const hit = await run({ ...PIN, energyKwhM2: 145, co2KgM2: 30 }, 10);
  assert.equal(hit.ignoredEnergy, undefined);
  assert.ok(!world.icaenUrls.some((u) => /between 1\d\d\.\d\d and/.test(u) && /energia_prim/.test(u)));
  install({ ...block([[10, 1965]]), icaen: [certAt(0, 10)] }); // the stub answers the town-wide query with a row
  const elsewhere = await run({ ...PIN, energyKwhM2: 321, co2KgM2: 64 }, 10);
  assert.equal(elsewhere.ignoredEnergy, undefined);
  assert.equal(elsewhere.candidates[0].signals!.kwh, "miss");
});

test("value-only search with no match town-wide records ignoredEnergy (not when limited to a postcode)", async () => {
  install({ icaen: [] });
  const r = await run({ energyKwhM2: 321, co2KgM2: 64 }, 10);
  assert.equal(r.ignoredEnergy!.energy_kwh_m2, 321);
  assert.ok(r.warnings.some((x) => /No ICAEN certificate matched those energy figures/.test(x)));
  const pc = await run({ energyKwhM2: 322, co2KgM2: 64, postalCode: "08020" }, 10);
  assert.equal(pc.ignoredEnergy, undefined);
});

// ---------- 3. build-year window ----------
test("±5 years share the top inspection tier; years 1–5 off fade smoothly below the exact year", () => {
  for (const [listed, cad] of [[1965, 1963], [1975, 1970]]) assert.equal(yearTier({ yearBuilt: listed }, cad), 0);
  const rough = [0, 1, 2, 3, 4, 5].map((d) => roughParcel({ yearBuilt: 1970 }, { parcelRef: ref(0), year: 1970 + d }).pts);
  const points = [0, 1, 2, 3, 4, 5, 6].map((d) => yearPoints(1970, 1970 + d, "y").pts);
  rough.slice(1).forEach((v, i) => assert.ok(v < rough[i] && rough[i] - v <= 3, rough.join()));
  // the exact year stands clear of the rest (listings copy it from the Cadastre); from one year off the decay is smooth
  assert.equal(points[0], YEAR_EXACT_POINTS);
  points.slice(2).forEach((v, i) => assert.ok(v < points[i + 1] && points[i + 1] - v <= (i === 4 ? 6 : 3), points.join()));
  assert.ok(points[1] < points[0]);
  assert.ok(rough.every((v) => v > 0));
  assert.equal(yearPoints(1975, 1970, "y").sig, undefined); // 4–5 years off is not counted as a miss
  assert.ok(roughParcel({ yearBuilt: 1970 }, { parcelRef: ref(0), year: 1976 }).drop);
});

test("a parcel 5 years off is inspected before unknown-year ones, and the exact year first of all", async () => {
  const w = block([[10, 1970], [100, 1970], [120, 1975]]);
  w.bu = gml(
    feature(ref(0), north(10), PIN.lon, 1970).replace(/<bu-core2d:dateOfConstruction>.*<\/bu-core2d:dateOfConstruction>/, ""), // year unknown
    feature(ref(1), north(100), PIN.lon, 1970),
    feature(ref(2), north(120), PIN.lon, 1975),
  );
  install(w);
  await run({ ...PIN, yearBuilt: 1975 }, 10, 5, new Budget(6));
  assert.deepEqual(unitCalls(), [ref(2), ref(1)]);
});

// ---------- 4. narrowing by description ----------
const metro = () => setTransitData({ v: 1, p: [["Verdaguer", "metro", north(150), PIN.lon]] });
const spread = () => block([[-140, 1965], [-100, 1965], [-60, 1965], [60, 1965], [100, 1965], [140, 1965]]);

test("a metro station with walking minutes narrows the parcels before any unit list is read", async () => {
  metro();
  install(spread());
  const r = await run({ ...PIN, description: "a 1 minuto del metro Verdaguer" }, 10);
  const n = r.searchNarrowing!;
  assert.equal(n.anchors[0].radiusM, 130); // 80 m + 50 m
  assert.deepEqual([n.parcelsBefore, n.parcelsAfter, n.fallback], [6, 3, false]);
  assert.deepEqual(unitCalls().sort(), [ref(3), ref(4), ref(5)]);
  assert.deepEqual([r.coverage.filtered, r.coverage.examined, r.pagination.hasMore], [6, 3, true]);
  // the follow-up call finds nothing left inside the anchor, so it sweeps the rest of the circle
  install(spread());
  const next = await run({ ...PIN, description: "a 1 minuto del metro Verdaguer", excludeRefs: r.pagination.nextExcludeRefs }, 10);
  assert.equal(next.searchNarrowing!.fallback, true);
  assert.equal(next.pagination.hasMore, false);
});

test("an anchor that misses the circle falls back to all parcels and says so", async () => {
  setTransitData({ v: 1, p: [["Verdaguer", "metro", north(5000), PIN.lon]] });
  install(spread());
  const r = await run({ ...PIN, description: "a 2 minutos del metro Verdaguer" }, 10);
  assert.deepEqual([r.searchNarrowing!.fallback, r.searchNarrowing!.parcelsAfter], [true, 6]);
  assert.equal(unitCalls().length, 6);
  assert.ok(r.warnings.some((w) => /match none of the 6 candidate parcels/.test(w)));
});

test("a street in the description is located from the certificates in the circle", async () => {
  assert.deepEqual(extractStreets("Piso junto a la Rambla de Guipúscoa, cerca de la calle Marina.").map((s) => [s.name, s.cue]), [["Rambla de Guipúscoa", "next"], ["calle Marina", "near"]]);
  install({ ...spread(), icaen: [certAt(0, -140, { adre_a: "Carrer de la MARINA" })] });
  const r = await run({ ...PIN, description: "junto a la calle Marina" }, 10);
  assert.equal(r.searchNarrowing!.anchors[0].type, "street");
  assert.deepEqual(unitCalls().sort(), [ref(0), ref(1), ref(2)]); // within 100 m of the street's certificate
});

test("a landmark-type place is geocoded only when not every parcel fits the budget", async () => {
  const description = "cerca del Mercat del Clot";
  install(spread());
  await run({ ...PIN, lat: PIN.lat + 1e-7, description }, 10, 5, new Budget(45), { enrich: false });
  const before = world.calls.findIndex((u) => u.includes("Consulta_DNPRC"));
  assert.ok(!world.calls.slice(0, before).some((u) => u.includes("nominatim")));
  install(spread());
  const stub = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) =>
    String(input).includes("nominatim") ? (world.calls.push(String(input)), new Response(JSON.stringify([{ lat: String(north(150)), lon: String(PIN.lon) }]))) : stub(input)) as typeof fetch;
  const r = await run({ ...PIN, description: "a 1 minuto del Mercat del Clot" }, 10, 5, new Budget(12), { enrich: false });
  assert.ok(world.calls.findIndex((u) => u.includes("nominatim")) < world.calls.findIndex((u) => u.includes("Consulta_DNPRC")));
  assert.equal(r.searchNarrowing!.parcelsAfter, 3);
  assert.ok(unitCalls().every((x) => [ref(3), ref(4), ref(5)].includes(x)));
});

test("no description: no geocoder request and no narrowing", async () => {
  install(spread());
  const r = await run({ ...PIN }, 10);
  assert.equal(r.searchNarrowing, undefined);
  assert.equal(callsTo("nominatim") + callsTo("overpass"), 0);
});
