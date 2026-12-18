// Regression tests for the e9f71d26 re-test (items 1–12). All network stubbed.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { icaenRow, feature, gml, dnprc, flatsTo, install, restoreFetch, callsTo, world } from "./fixtures.js";
import { findListing, CandidateBuilding } from "../findListing.js";
import { annotateBayes } from "../bayes.js";
import { Budget, BudgetExceededError, getText, SUBREQUEST_CAP } from "../http.js";
import { floorFromText, floorClues } from "../textClues.js";
import { setTransitData, splitPlaceName } from "../poi.js";
import { extractPlaces, resolvePlaces } from "../spatialLikelihood.js";
import { analyseView, HeightPoint } from "../visualMatch.js";
import { mergeAddresses } from "../addresses.js";
import { screen } from "../screen.js";
import { buildServer } from "../mcp.js";
import worker from "../worker.js";

afterEach(() => restoreFetch());

// Pins inside the Barcelona box, one per test so no in-memory cache is shared.
const PIN = (n: number) => ({ lat: 41.37 + n * 0.006, lon: 2.14 + n * 0.006 });
const north = (p: { lat: number; lon: number }, m: number) => ({ lat: p.lat + m / 111_320, lon: p.lon });
const ref = (n: number, k = 0) => `${String(n).padStart(2, "0")}${String(k).padStart(5, "0")}DF3880A`;
const facts = { areaM2: 106, floor: "3", yearBuilt: 1965 };
type Any = Record<string, any>;

/** `n` identical residential parcels around a pin. */
function dense(t: number, count: number) {
  const p = PIN(t);
  const feats: string[] = [];
  const dn: Record<string, string> = {};
  for (let i = 0; i < count; i++) {
    const r = ref(t, i);
    const q = north(p, 10 + i);
    feats.push(feature(r, q.lat, q.lon, 1965, 24));
    dn[r] = dnprc(r, "HUELVA", String(i + 1), flatsTo(6, 100));
  }
  return { p, bu: gml(...feats), dnprc: dn };
}
/** Wrap the installed stub: `over` may answer a URL itself. */
function intercept(over: (url: string) => Response | undefined) {
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => over(String(input)) ?? inner(input, init)) as typeof fetch;
}

test("1: relativeShare follows the ranking score, never increases down the list, sums to 1", () => {
  // the lower-ranked building has far more log-likelihood: it used to get the larger share
  const bs = [
    { number: "607", bestScore: 12, matches: [], signals: {} },
    { number: "613", bestScore: -5, matches: [], signals: { kwh: "exact", co2: "exact" } },
    { number: "106", bestScore: -8, matches: [], signals: { kwh: "exact" } },
  ] as CandidateBuilding[];
  annotateBayes(bs);
  const s = bs.map((b) => b.relativeShare!);
  assert.ok(s[0] > s[1] && s[1] >= s[2], s.join(" "));
  assert.ok(Math.abs(s.reduce((a, b) => a + b, 0) - 1) < 0.01);
  for (const b of bs) assert.equal(b.probability, b.relativeShare);
});

test("2: tourist flats are still counted when parcel examination uses up the budget, at 260 m", async () => {
  const w = dense(2, 80);
  install({ bu: w.bu, dnprc: w.dnprc, hut: [{ CARRER: "HUELVA", NUM1: "1", LATITUD_Y: String(w.p.lat), LONGITUD_X: String(w.p.lon) }] });
  const r = (await findListing({ ...w.p, radiusM: 260, ...facts, avoidTouristFlats: true }, 30)) as Any;
  assert.equal(r.enrichment.touristFlats, "checked");
  assert.ok(r.candidates.every((c: Any) => c.touristFlats));
  assert.ok(r.subrequestsUsed <= SUBREQUEST_CAP);
  assert.equal(r.subrequestsUsed, world.calls.length);
});

test("2: a registry hiccup is retried; a lasting failure always leaves a warning", async () => {
  const w = dense(3, 3);
  install({ bu: w.bu, dnprc: w.dnprc });
  let n = 0;
  intercept((u) => (u.includes("opendata-ajuntament") && ++n === 1 ? new Response("x", { status: 520 }) : undefined));
  const ok = (await findListing({ ...w.p, ...facts }, 5)) as Any;
  assert.equal(ok.enrichment.touristFlats, "checked");

  const v = dense(4, 3);
  install({ bu: v.bu, dnprc: v.dnprc, ckanFails: true });
  const bad = (await findListing({ ...v.p, ...facts, avoidTouristFlats: true }, 5)) as Any;
  assert.equal(bad.enrichment.touristFlats, "unavailable");
  assert.ok(bad.warnings.some((x: string) => /HUT check skipped.*NOT applied/.test(x)));
  assert.equal(callsTo("opendata-ajuntament"), 3);

  const x = dense(5, 2);
  install({ bu: x.bu, dnprc: x.dnprc });
  const out = (await findListing({ ...x.p, ...facts, municipality: "Badalona" }, 5)) as Any;
  assert.ok(out.warnings.some((s: string) => /HUT\) check skipped/.test(s)));
});

test("3: a failed Cadastre map is 'unknown', not zero parcels", async () => {
  const p = PIN(6);
  install({ icaen: [icaenRow({ latitud: p.lat, longitud: p.lon })] });
  intercept((u) => (u.includes("wfsBU") ? new Response("x", { status: 520 }) : undefined));
  const r = (await findListing({ ...p, ...facts }, 5)) as Any;
  assert.equal(r.coverage.totalInRadius, null);
  assert.equal(r.parcelsInRadius, null);
  assert.equal(r.coverage.status, "failed");
  assert.equal(r.coverage.partial, true);
  assert.equal(r.coverage.icaenOnlyParcels, 1);
  assert.ok(r.warnings.some((x: string) => /coverage is UNKNOWN/.test(x)));
  assert.match(r.parcelsRoughFilteredMeaning, /REMOVED/);
});

test("3: a repeat call spends nothing on cached unit lists and reaches further parcels", async () => {
  const w = dense(7, 80);
  install({ bu: w.bu, dnprc: w.dnprc });
  const a = (await findListing({ ...w.p, radiusM: 150, ...facts }, 5)) as Any;
  const b = (await findListing({ ...w.p, radiusM: 150, ...facts }, 5)) as Any;
  assert.ok(a.coverage.examined >= 30 && a.coverage.examined < 45, String(a.coverage.examined));
  assert.ok(b.coverage.examined >= a.coverage.examined + 30, `${a.coverage.examined} -> ${b.coverage.examined}`);
  assert.equal(b.coverage.filtered, b.coverage.examined + b.coverage.unexamined);
});

test("4: getText retries 500/502/503/504/520-527 and network errors, not 4xx; Cloudflare's subrequest refusal ends the budget", async () => {
  for (const status of [500, 522, 527]) {
    let n = 0;
    globalThis.fetch = (async () => (++n < 3 ? new Response("x", { status }) : new Response("ok"))) as typeof fetch;
    assert.equal(await getText("https://example.org/a", 1000, undefined, { backoffMs: 1 }), "ok");
  }
  let n = 0;
  globalThis.fetch = (async () => { if (++n < 2) throw new TypeError("fetch failed"); return new Response("ok"); }) as typeof fetch;
  assert.equal(await getText("https://example.org/a", 1000, undefined, { backoffMs: 1 }), "ok");
  n = 0;
  globalThis.fetch = (async () => { n++; return new Response("x", { status: 404 }); }) as typeof fetch;
  await assert.rejects(() => getText("https://example.org/a"), /404/);
  assert.equal(n, 1);
  n = 0;
  globalThis.fetch = (async () => { n++; throw new Error("Too many subrequests by single Worker invocation."); }) as typeof fetch;
  const budget = new Budget(10);
  await assert.rejects(() => getText("https://example.org/a", 1000, budget), BudgetExceededError);
  assert.equal(n, 1);
  assert.equal(budget.remaining, 0);
  assert.equal(new Budget(45, 6).remaining, 39); // asset loads already made by the Worker
});

test("4: a unit list that keeps failing is listed in coverage.failed with a warning", async () => {
  const w = dense(8, 3);
  install({ bu: w.bu, dnprc: w.dnprc });
  const broken = ref(8, 1);
  intercept((u) => (u.includes(`RefCat=${broken}`) ? new Response("x", { status: 520 }) : undefined));
  const r = (await findListing({ ...w.p, ...facts }, 5)) as Any;
  assert.deepEqual(r.coverage.failed, [broken]);
  assert.equal(r.coverage.examined, 2);
  assert.ok(r.warnings.some((x: string) => x.includes(`unit list for ${broken} failed: HTTP 520`)));
});

test("5: nothing beyond the radius is returned, even when the footprint reaches into it", async () => {
  const p = PIN(9);
  const inside = north(p, 100), edge = north(p, 156), pinOfCert = north(p, 140);
  install({
    bu: gml(feature(ref(9, 1), inside.lat, inside.lon, 1965), feature(ref(9, 2), edge.lat, edge.lon, 1965)),
    icaen: [icaenRow({ latitud: pinOfCert.lat, longitud: pinOfCert.lon, referencia_cadastral: ref(9, 2) + "0001AA" })],
    dnprc: { [ref(9, 1)]: dnprc(ref(9, 1), "HUELVA", "1", flatsTo(6, 100)) },
  });
  const r = (await findListing({ ...p, radiusM: 150, ...facts }, 10)) as Any;
  assert.deepEqual(r.candidates.map((c: Any) => c.parcelRef), [ref(9, 1)]);
  assert.ok(r.candidates.every((c: Any) => c.distanceM <= r.radiusM));
  assert.equal(r.outsideRadius[0].parcelRef, ref(9, 2));
  assert.equal(r.outsideRadius[0].distanceM, 156);
  assert.match(r.radiusRule, /<= 150 m/);
});

test("6: floor words in Spanish and Catalan", () => {
  const cases: [string, string][] = [
    ["Situado en una sexta planta con ascensor", "6"], ["en una séptima planta", "7"], ["sisena planta", "6"], ["la novena planta", "9"],
    ["desena planta", "10"], ["en una sexta y última planta", "6"], ["es una 6a planta", "6"], ["piso en 6ª con vistas", "6"], ["está en la planta 6", "6"],
    ["piso 6, exterior", "6"], ["4º 2ª con ascensor", "4"],
  ];
  for (const [text, want] of cases) assert.equal(floorClues(undefined, text)?.description, want, text);
  for (const text of ["en 1ª línea de mar", "materiales de 1ª calidad", "piso 2 habitaciones", "un edificio de 6 plantas"]) assert.equal(floorFromText(text), undefined, text);
});

test("6: a description floor that contradicts floor is reported and both floors are scored", async () => {
  const p = PIN(10);
  install({ icaen: [icaenRow({ latitud: p.lat, longitud: p.lon, pis: "6", referencia_cadastral: ref(10) + "0001AA" })] });
  const r = (await findListing({ ...p, floor: "7", description: "Situado en una sexta planta." }, 5)) as Any;
  assert.deepEqual([r.floorClues.parameter, r.floorClues.description, r.floorClues.conflict], ["7", "6", true]);
  assert.ok(r.warnings.some((x: string) => /Floor conflict/.test(x)));
  assert.equal(r.candidates[0].signals.floor, "near");
  assert.match(r.candidates[0].confidenceWhy, /floor conflict/);
  assert.equal(r.query.altFloor, undefined);
});

test("7: conjoined station names are split, names with an internal 'i' survive", async () => {
  setTransitData([
    { name: "La Sagrera", type: "metro", lat: 41.4227, lon: 2.1869 },
    { name: "Fabra i Puig", type: "metro", lat: 41.4301, lon: 2.1838 },
    { name: "Verdaguer", type: "metro", lat: 41.3995, lon: 2.1675 },
  ]);
  assert.deepEqual(splitPlaceName("la Sagrera y Fabra i Puig"), ["la Sagrera", "Fabra i Puig"]);
  assert.deepEqual(splitPlaceName("Fabra i Puig"), ["Fabra i Puig"]);
  assert.deepEqual(splitPlaceName("Pi i Margall"), ["Pi i Margall"]); // nothing resolves: left alone
  const places = extractPlaces("La proximidad a las estaciones de metro de la Sagrera y Fabra i Puig, así como autobús. Metro Verdaguer, Fabra i Puig.");
  install({});
  const r = await resolvePlaces(places, new Budget(10));
  assert.deepEqual(r.unresolved.map((x) => x.name), []);
  for (const name of ["la Sagrera", "Fabra i Puig", "Verdaguer"]) assert.ok(r.anchors.some((a) => a.name === name), name);
  setTransitData([]);
});

test("8: viewerM and groundM share a datum; the viewer is above the ground", () => {
  const lat = 41.409469, lon = 2.1847185;
  const points: HeightPoint[] = [];
  for (let x = -10; x <= 10; x++) for (let y = -10; y <= 10; y++)
    points.push({ lat: lat + y / 111_320, lon: lon + x / (111_320 * Math.cos((lat * Math.PI) / 180)), h: 21.9 });
  for (const floor of ["bajo", "1", "6"]) {
    const v = analyseView(points, lat, lon, floor, ["S"])!;
    assert.ok(v.viewerM > v.groundM, floor);
    assert.ok(Math.abs(v.viewerM - v.groundM - v.viewerAboveGroundM) < 0.11);
  }
  assert.equal(analyseView(points, lat, lon, "6", ["S"])!.viewerM, 42.9);
});

test("9: corner buildings show both streets, in radius candidates and in screen_building", async () => {
  assert.deepEqual(mergeAddresses(["CL VALENCIA 568", "Carrer València 568"], ["CL INDEPENDENCIA 279"]), ["CL VALENCIA 568", "CL INDEPENDENCIA 279"]);
  const p = PIN(11);
  const r1 = ref(11, 1);
  install({
    bu: gml(feature(r1, p.lat, p.lon, 1965)),
    dnprc: { [r1]: dnprc(r1, "INDEPENDENCIA", "279", flatsTo(6, 100)) },
    icaen: [icaenRow({ latitud: p.lat, longitud: p.lon, adre_a: "Carrer Valencia", numero: "568", referencia_cadastral: r1 + "0001AA" })],
  });
  const c = ((await findListing({ ...p, ...facts }, 5)) as Any).candidates[0];
  assert.deepEqual(c.addresses, ["Carrer Valencia 568", "CL INDEPENDENCIA 279"]);
  assert.deepEqual(c.cadastreAddresses, ["CL INDEPENDENCIA 279"]);
  assert.deepEqual(c.icaenAddresses, ["Carrer Valencia 568"]);
  intercept((u) => (u.includes("Consulta_CPMRC")
    ? new Response(`<a><geo><xcen>${p.lon}</xcen><ycen>${p.lat}</ycen></geo><ldt>CL INDEPENDENCIA 279 BARCELONA (BARCELONA)</ldt></a>`) : undefined));
  const s = await screen(r1, { layers: false });
  assert.equal(s.cadastreAddress, "CL INDEPENDENCIA 279 BARCELONA (BARCELONA)");
  assert.deepEqual(s.addresses, ["CL INDEPENDENCIA 279", "Carrer Valencia 568"]);
});

test("10: both tools accept fetch_metadata and fetch_listing_pages", async () => {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "1" });
  await buildServer().connect(a);
  await client.connect(b);
  const tools = (await client.listTools()).tools;
  for (const name of ["match_cross_portal_listings", "find_listing_building"]) {
    const props = Object.keys((tools.find((t) => t.name === name)!.inputSchema as Any).properties);
    assert.ok(props.includes("fetch_metadata") && props.includes("fetch_listing_pages"), name);
  }
  for (const alias of ["fetch_metadata", "fetch_listing_pages"]) {
    install({});
    await client.callTool({ name: "match_cross_portal_listings", arguments: { target: { price_eur: 1 }, candidates: [{ url: `https://www.example.org/${alias}` }], [alias]: true } });
    assert.ok(callsTo("example.org") > 0, alias);
  }
  await client.close();
});

test("11: /health returns JSON with version and, when bound, the deployment id", async () => {
  const res = await worker.fetch(new Request("https://w.example/health"), { CF_VERSION_METADATA: { id: "e9f71d26", timestamp: "t" } } as never);
  const body = (await res.json()) as Any;
  assert.equal(res.status, 200);
  assert.equal(body.status, "ok");
  assert.equal(body.name, "bcn-building-mcp");
  assert.ok(body.version && body.buildId);
  assert.equal(body.deployment.id, "e9f71d26");
});

const street = { street: "Carrer de Huelva", municipality: "Barcelona", postalCode: "08020", areaM2: 106, areaType: "built" as const, floor: "3", energyKwhM2: 145 };
const two = (t: number) => [["76", ref(t, 76), "146.78"], ["67", ref(t, 67), "143.02"]].map(([numero, r, kwh]) =>
  icaenRow({ numero, referencia_cadastral: r + "0001AA", metres_cadastre: 80, energia_prim_ria_no_renovable: kwh, adre_a: "Carrer de Huelva" }));

test("12: a tie is broken with Cadastre flat sizes without raising confidence", async () => {
  install({
    icaen: two(12),
    dnprc: { [ref(12, 76)]: dnprc(ref(12, 76), "HUELVA", "76", flatsTo(6, 60)), [ref(12, 67)]: dnprc(ref(12, 67), "HUELVA", "67", flatsTo(6, 106)) },
  });
  const r = (await findListing(street, 5)) as Any;
  assert.equal(r.candidates[0].number, "67");
  assert.ok(r.candidates[0].bestScore > r.candidates[1].bestScore);
  assert.equal(r.candidates[0].confidence, "medium");
  assert.equal(r.tie, undefined);
});

test("12: a genuine tie is stated explicitly, with equal shares", async () => {
  install({
    icaen: two(13).map((x) => ({ ...x, codi_postal: "08019" })),
    dnprc: { [ref(13, 76)]: dnprc(ref(13, 76), "HUELVA", "76", flatsTo(6, 106)), [ref(13, 67)]: dnprc(ref(13, 67), "HUELVA", "67", flatsTo(6, 106)) },
  });
  const r = (await findListing({ ...street, postalCode: "08019" }, 1)) as Any;
  assert.equal(r.tie.count, 2);
  assert.match(r.scoringNote, /TIE: 2 buildings share the top score/);
  assert.notEqual(r.candidates[0].confidence, "high");
});
