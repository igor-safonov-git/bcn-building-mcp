// Worker reliability: lazy assets, the string scanner for Consulta_DNPRC, block prefetch / write-back on KV, precision-aware
// shared pairs, rounded scores and a monotonic absoluteShare. All network stubbed.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { XMLParser } from "fast-xml-parser";
import { parseDnprc, parseDnprcXml } from "../cadastre.js";
import { kvUnitIndex, chainIndexes, setPreIndex, unitBlockKey, KvLike, PreIndex } from "../preindex.js";
import { findListing, rank, capSharedExactPair, roundScore, CandidateBuilding, ListingFacts } from "../findListing.js";
import { annotateAbsolute, annotateBayes } from "../bayes.js";
import { sweepListing } from "../identify.js";
import { setTransitData } from "../poi.js";
import { setBarriData, barrisLoaded } from "../barris.js";
import { setParcelsSummaryData, parcelsSummaryLoaded } from "../parcelsSummary.js";
import { readFileSync } from "node:fs";
import { Budget } from "../http.js";
import { clearMemoryCache } from "../cache.js";
import type { EnergyCert } from "../icaen.js";
import { geocode, normaliseCatalanAddress } from "../geocode.js";
import worker from "../worker.js";
import { install, restoreFetch, world, feature, gml, dnprc, flatsTo, callsTo, icaenRow } from "./fixtures.js";

afterEach(() => { restoreFetch(); setPreIndex(undefined); setTransitData([]); setBarriData(undefined); setParcelsSummaryData(undefined); clearMemoryCache(); });

// ---------- lazy assets ----------
function recordingAssets() {
  const paths: string[] = [];
  return { paths, env: { ASSETS: { fetch: async (r: Request) => { paths.push(new URL(r.url).pathname); return new Response("nf", { status: 404 }); } } } };
}
const rpc = async (env: unknown, method: string, params: unknown) => {
  const res = await worker.fetch(new Request("https://w.example/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }), env as never);
  return res.text();
};
const tool = (env: unknown, name: string, args: unknown) => rpc(env, "tools/call", { name, arguments: args });
const files = (paths: string[]) => [...new Set(paths.map((p) => p.slice(1).replace(/\.json(\.gz)?$/, "")))].sort();

test("Worker: protocol calls and record_ground_truth load no asset", async () => {
  const { paths, env } = recordingAssets();
  await rpc(env, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  await rpc(env, "tools/list", {});
  await tool(env, "record_ground_truth", { id: "x-1", address: "Carrer Fals 1", facts: {} });
  assert.deepEqual(paths, []);
});

test("Worker: pin searches load barris + the building index, transit only when the facts use it, never noise / heritage", async () => {
  install({});
  const pin = { lat: 41.4, lon: 2.1 };
  const cases: [Record<string, unknown>, Record<string, unknown>, string[]][] = [
    [{}, {}, ["barris", "parcels-summary"]],
    [{ neighbourhood: "Gràcia" }, { neighbourhood: "Gràcia" }, ["barris", "parcels-summary"]],
    [{ description: "2 min from Verdaguer" }, { description: "2 min from Verdaguer" }, ["barris", "parcels-summary", "transit"]],
    [{ poi_constraints: [{ name: "Verdaguer" }] }, { poiConstraints: [{ name: "Verdaguer", maxDistanceM: 400, kind: "near" }] }, ["barris", "parcels-summary", "transit"]],
  ];
  for (const [args, facts, want] of cases)
    for (const name of ["find_listing_building", "identify_listing", "internal"]) {
      const { paths, env } = recordingAssets();
      clearMemoryCache();
      if (name === "internal") {
        const res = await worker.fetch(new Request("https://w.example/internal/find", { method: "POST", body: JSON.stringify({ facts: { ...pin, ...facts } }) }), env);
        assert.equal(res.status, 200);
      } else assert.doesNotMatch(await tool(env, name, { ...pin, ...args }), /"isError":true/);
      assert.deepEqual(files(paths), want, `${name} ${JSON.stringify(args)}`);
    }
});

test("Worker: a search without a pin never loads the building index", async () => {
  install({});
  const { paths, env } = recordingAssets();
  await tool(env, "find_listing_building", { cert_number: "NOPE0000", neighbourhood: "Gràcia" });
  assert.deepEqual(files(paths), ["barris"]);
});

test("Worker: a pin search loads the deployed .gz building index, one request per file, once per isolate", async () => {
  install({});
  const paths: string[] = [];
  const env = { ASSETS: { fetch: async (r: Request) => {
    const path = new URL(r.url).pathname;
    paths.push(path);
    return path.endsWith(".gz") ? new Response(new Uint8Array(readFileSync(`public-data${path}`))) : new Response("nf", { status: 404 });
  } } };
  assert.equal(barrisLoaded() || parcelsSummaryLoaded(), false);
  for (let i = 0; i < 2; i++) assert.doesNotMatch(await tool(env, "find_listing_building", { lat: 41.4, lon: 2.17 }), /"isError":true/);
  assert.equal(parcelsSummaryLoaded(), true);
  assert.deepEqual(paths, ["/barris.json.gz", "/parcels-summary.json.gz"]);
});

test("Worker: asset requests are charged to the search's budget", async () => {
  install({});
  const { paths, env } = recordingAssets();
  const res = await worker.fetch(new Request("https://w.example/internal/find", { method: "POST", body: JSON.stringify({ facts: { certNumber: "NOPE0000", description: "quiet flat" } }) }), env);
  const r = (await res.json()) as { subrequestsUsed: number };
  assert.equal(paths.length, 2); // transit.json.gz, then transit.json
  assert.equal(r.subrequestsUsed, world.calls.length + 2);
});

test("Worker: screen_building loads noise / heritage / transit, and nothing with layers=false", async () => {
  install({});
  const off = recordingAssets();
  await tool(off.env, "screen_building", { address_or_ref: "1111111DF3811A", layers: false });
  assert.deepEqual(off.paths, []);
  const on = recordingAssets();
  await tool(on.env, "screen_building", { address_or_ref: "1111111DF3811A" });
  assert.deepEqual(files(on.paths), ["heritage", "noise", "transit"]);
});

// ---------- Consulta_DNPRC scanner ----------
const domParser = new XMLParser({ ignoreAttributes: true, removeNSPrefix: true, parseTagValue: false });
const BI = `<?xml version="1.0" encoding="utf-8"?><consulta_dnp xmlns="http://www.catastro.meh.es/"><control><cudnp>1</cudnp></control><bico><bi>
<idbi><cn>UR</cn><rc><pc1>9872023</pc1><pc2>VH5797S</pc2><car>0001</car><cc1>W</cc1><cc2>X</cc2></rc></idbi>
<dt><np>BARCELONA</np><locs><lous><lourb><dir><cv>1</cv><tv>CL</tv><nv>D&apos;EN ROC &amp; PI</nv><pnp>8</pnp></dir><loint><es> 1 </es><pt>02</pt><pu/></loint></lourb></lous></locs></dt>
<ldt>CL D&apos;EN ROC &amp; PI 8 Es:1 Pl:02 &lt;BARCELONA&gt; &quot;X&quot;</ldt><debi><luso>Residencial</luso><sfc>87</sfc><ant>1931</ant></debi></bi>
<lcons><cons><lcd>VIVIENDA</lcd></cons></lcons></bico></consulta_dnp>`;
const ERR = `<?xml version="1.0"?><consulta_dnp xmlns="http://www.catastro.meh.es/"><control><cuerr>1</cuerr></control><lerr><err><cod>5</cod><des>NO EXISTE NING&#218;N INMUEBLE</des></err></lerr></consulta_dnp>`;

test("parseDnprcXml returns what the DOM parser path returns", () => {
  const list = dnprc("1111111DF3811A", "HUELVA", "70", [{ floor: "01", m2: 70 }, { floor: "-1", m2: 12, use: "Almacen-Estacionamiento" }]);
  const bare = list.replace(/<debi>[\s\S]*?<\/debi>/g, "").replace("<pu>01</pu>", "<pu></pu>");
  for (const x of [BI, list, bare, "<html>oops</html>", ""]) assert.deepStrictEqual(parseDnprcXml(x), parseDnprc(domParser.parse(x)));
  const one = parseDnprcXml(BI).units[0];
  assert.deepEqual([one.ref, one.stair, one.floor, one.door, one.street, one.portal, one.areaM2, one.yearBuilt], ["9872023VH5797S0001WX", "1", "02", undefined, "CL D'EN ROC & PI", "8", 87, 1931]);
  assert.equal(one.address, `CL D'EN ROC & PI 8 Es:1 Pl:02 <BARCELONA> "X"`);
  assert.deepEqual(parseDnprcXml(ERR).errors, ["5: NO EXISTE NINGÚN INMUEBLE"]); // numeric entities are decoded too
  assert.equal(parseDnprcXml(list.replace(/<(\/?)(\w)/g, "<$1a:$2")).list.length, 2); // namespace prefixes
});

// ---------- block prefetch ----------
function fakeKv() {
  const data = new Map<string, string>();
  const gets: string[] = [];
  const kv: KvLike = { get: async (k) => { gets.push(k); return data.get(k) ?? null; }, put: async (k, v) => void data.set(k, v) };
  return { kv, data, gets };
}
/** Parcel `i` of city block `b`. */
const ref = (b: number, i = 0) => `${String(10000 + b)}${String(10 + i)}DF3811A`;
const unit = (r: string) => [{ ref: r + "0001XY", floor: "01", use: "Residencial", areaM2: 70 }];
const store = (data: Map<string, string>, refs: string[]) => {
  for (const r of refs) data.set(unitBlockKey(r), JSON.stringify({ ...JSON.parse(data.get(unitBlockKey(r)) ?? "{}"), [r]: unit(r) }));
};

test("prefetch: one read per block in priority order, within keepFree and maxBlocks", async () => {
  const { kv, data, gets } = fakeKv();
  store(data, [ref(3, 0), ref(3, 1), ref(1, 0), ref(2, 0)]);
  const refs = [ref(3, 0), ref(1, 0), ref(3, 1), ref(2, 0)];
  const hits = await kvUnitIndex(kv).prefetchUnitBlocks!(refs, new Budget(10), { maxBlocks: 2 });
  assert.deepEqual(gets, [unitBlockKey(ref(3)), unitBlockKey(ref(1))]);
  assert.deepEqual([...hits.keys()].sort(), [ref(1, 0), ref(3, 0), ref(3, 1)]);
  const b = new Budget(10, 7);
  await kvUnitIndex(kv).prefetchUnitBlocks!(refs, b, { keepFree: 2 });
  assert.equal(b.used, 8);
});

test("prefetch: a cold store is given up after 4 empty blocks, yet still accepts the write-back", async () => {
  const { kv, data, gets } = fakeKv();
  const idx = kvUnitIndex(kv);
  const refs = Array.from({ length: 10 }, (_, b) => ref(b));
  const budget = new Budget(20);
  assert.equal((await idx.prefetchUnitBlocks!(refs, budget)).size, 0);
  assert.equal(gets.length, 4);
  assert.equal(await idx.unitList!(ref(7), budget), undefined);
  assert.equal(gets.length, 4); // no request spent on an unread block
  idx.rememberUnitList!(ref(7), unit(ref(7)));
  assert.equal(await idx.flushUnitLists!(budget), 1);
  assert.ok(data.has(unitBlockKey(ref(7))));
});

test("prefetch: a hit keeps the store warm through later empty blocks", async () => {
  const { kv, data, gets } = fakeKv();
  store(data, [ref(0), ref(9)]);
  const hits = await kvUnitIndex(kv).prefetchUnitBlocks!(Array.from({ length: 10 }, (_, b) => ref(b)), new Budget(20));
  assert.deepEqual([hits.size, gets.length], [2, 10]);
});

test("chained indexes offer prefetch / write-back only when a member has them", async () => {
  const plain: PreIndex = { unitList: async () => undefined };
  const c = chainIndexes(plain)!;
  assert.deepEqual([c.prefetchUnitBlocks, c.flushUnitLists], [undefined, undefined]);
  const { kv, data } = fakeKv();
  store(data, [ref(0)]);
  assert.equal((await chainIndexes(plain, kvUnitIndex(kv))!.prefetchUnitBlocks!([ref(0)], new Budget(5))).size, 1);
});

/** `n` parcels spread over `blocks` city blocks inside one circle. */
function circle(n: number, blocks: number) {
  const refs = Array.from({ length: n }, (_, i) => ref(i % blocks, Math.floor(i / blocks)));
  const bu = gml(...refs.map((r, i) => feature(r, 41.4 + (i % 9) * 0.00012, 2.1 + Math.floor(i / 9) * 0.00012, 1965)));
  return { refs, world: { bu, dnprc: Object.fromEntries(refs.map((r, i) => [r, dnprc(r, "HUELVA", String(i + 1), flatsTo(5, 98))])) } };
}
const pinFacts: ListingFacts = { lat: 41.4, lon: 2.1, radiusM: 250, yearBuilt: 1965, floor: "3", areaM2: 98 };
type Radius = { parcelsExamined: number; subrequestsUsed: number };

test("radius search on a warm store: 81 parcels in 10 blocks are all examined in one pass", async () => {
  const { refs, world: w } = circle(81, 10);
  const { kv, data } = fakeKv();
  store(data, refs);
  install(w);
  setPreIndex(kvUnitIndex(kv));
  const r = (await findListing(pinFacts, 5)) as unknown as Radius;
  assert.equal(r.parcelsExamined, 81);
  assert.equal(callsTo("Consulta_DNPRC"), 0);
  assert.ok(r.subrequestsUsed <= 45);
});

test("radius search on a cold store: what was read live is written back, within the budget", async () => {
  for (const blocks of [1, 10, 40]) {
    const { world: w } = circle(81, blocks);
    const { kv, data, gets } = fakeKv();
    install(w);
    clearMemoryCache();
    setPreIndex(kvUnitIndex(kv));
    const r = (await findListing(pinFacts, 5)) as unknown as Radius;
    assert.ok(data.size >= 1, `${blocks} blocks: nothing written`);
    assert.ok(gets.length <= 4 + data.size, `${blocks} blocks: ${gets.length} reads`);
    assert.ok(r.parcelsExamined >= 28, `${blocks} blocks: ${r.parcelsExamined} examined`);
    assert.ok(r.subrequestsUsed <= 45);
  }
});

// ---------- precision of shared pairs ----------
const cert = (n: number, kwh: number, co2: number) => ({ id: `c${n}`, cadastralRef: `${ref(n)}0001AA`, address: `Carrer Fals ${n}`, energyKwhM2: kwh, co2KgM2: co2 }) as EnergyCert;

test("shared exact pair is judged at the listing's precision", () => {
  const capped = (listed: [number, number], other: [number, number]) => {
    const f: ListingFacts = { energyKwhM2: listed[0], co2KgM2: listed[1] };
    const certs = [cert(1, listed[0], listed[1]), cert(2, ...other)];
    const out = capSharedExactPair(rank(certs, f), certs, f);
    return out.find((b) => b.parcelRef === ref(1))!.confidence === "medium";
  };
  assert.equal(capped([143.02, 29.95], [142.99, 29.92]), false);
  assert.equal(capped([143.02, 29.95], [143.02, 29.95]), true);
  assert.equal(capped([143.1, 29.9], [143.14, 29.86]), true);
  assert.equal(capped([143.1, 29.9], [143.17, 29.9]), false);
  assert.equal(capped([143, 29], [143.9, 29.9]), true);
  assert.equal(capped([143, 29], [144, 29]), false);
});

// ---------- rounded scores ----------
test("scores carry one decimal at most", async () => {
  assert.equal(roundScore(64.10000000000001), 64.1);
  const mk = (bestScore: number) => ({ number: "1", parcelRef: ref(0), bestScore, matches: [] }) as CandidateBuilding;
  const r = await sweepListing({}, async () => ({ candidates: [mk(34.1 + 30)], warnings: [] }));
  assert.equal(r.candidates[0].bestScore, 64.1);
  assert.equal(r.sweep.perPass[0].topScore, 64.1);
  const { world: w } = circle(9, 1);
  install({ ...w, icaen: [icaenRow({ referencia_cadastral: ref(0) + "0001AA" })] });
  const out = await findListing({ ...pinFacts, description: "Flat in Carrer de Huelva" }, 9);
  for (const b of out.candidates) for (const s of [b.bestScore, b.score, ...b.matches.map((m) => m.score)]) if (s !== undefined) assert.equal(s, roundScore(s));
});

// ---------- absolute share ----------
test("absoluteShare follows the points ranking and keeps noneOfThese; log-odds ranking is unchanged", () => {
  const mk = () => [
    { number: "1", bestScore: 60, matches: [], signals: { year: "exact" } },
    { number: "2", bestScore: 40, matches: [], signals: { kwh: "exact", co2: "exact" } },
  ] as CandidateBuilding[];
  const scope = { inScope: 10, unexamined: 2 };
  const raw = mk();
  annotateBayes(raw);
  raw.forEach((b) => delete b.relativeShare);
  const exact = annotateAbsolute(raw, scope);
  assert.ok(raw[1].absoluteShare! > raw[0].absoluteShare!); // evidence alone disagrees with the points order

  const pts = annotateBayes(mk(), { rankBy: "score" });
  const c = annotateAbsolute(pts, scope, { rankBy: "score" });
  assert.equal(c.noneOfThese, exact.noneOfThese);
  assert.ok(pts[0].absoluteShare! > pts[1].absoluteShare!);
  assert.ok(Math.abs(pts[0].absoluteShare! + pts[1].absoluteShare! + c.noneOfThese - 1) < 0.002);
  assert.ok(Math.abs(pts[0].absoluteShare! / (1 - c.noneOfThese) - pts[0].relativeShare!) < 0.002);

  const odds = annotateBayes(mk(), { rankBy: "logodds" });
  annotateAbsolute(odds, scope, { rankBy: "logodds" });
  assert.deepEqual(odds.map((b) => b.absoluteShare), [raw[1].absoluteShare, raw[0].absoluteShare]);
});

// ---------- geocoder street prefixes ----------
test("normaliseCatalanAddress rewrites Spanish and abbreviated street types", () => {
  const cases: Record<string, string[]> = {
    Carrer: ["Calle", "C/", "C/.", "C.", "CALLE", "calle"],
    Avinguda: ["Avenida", "Avda.", "Avda", "Av."],
    "Plaça": ["Plaza", "Pza.", "Pza", "Pl."],
    Passeig: ["Paseo", "Pº", "P.º", "Pso."],
    Passatge: ["Pasaje", "Pje.", "Pje"],
    Travessera: ["Travesía", "TRAVESÍA", "Travesia", "Trav."],
    "Camí": ["Camino", "Cno."],
    Carretera: ["Carretera", "Ctra."],
    Ronda: ["Ronda", "Rda."],
    Rambla: ["Rambla", "Rbla."],
  };
  for (const [want, forms] of Object.entries(cases))
    for (const form of forms) assert.equal(normaliseCatalanAddress(`${form} Exemple, 5`), `${want} Exemple, 5`, form);
  for (const [input, want] of [
    ["Calle del Rec, 22, Barcelona", "Carrer del Rec, 22, Barcelona"],
    ["Calle del Consell de Cent, 330, Barcelona", "Carrer del Consell de Cent, 330, Barcelona"],
    ["Calle d'Aragó, 386, Barcelona", "Carrer d'Aragó, 386, Barcelona"],
    ["Avenida Diagonal, 400, Barcelona", "Avinguda Diagonal, 400, Barcelona"],
    ["Plaza Catalunya, 1, Barcelona", "Plaça Catalunya, 1, Barcelona"],
    ["Paseo de Gracia, 10, Barcelona", "Passeig de Gracia, 10, Barcelona"],
    ["C/Aragó 10", "Carrer Aragó 10"],
    ["c.Aragó 10", "Carrer Aragó 10"],
    ["Av.Diagonal 400", "Avinguda Diagonal 400"],
    ["PºSant Joan 3", "Passeig Sant Joan 3"],
    ["  Calle   del Rec 22", "Carrer del Rec 22"],
  ]) assert.equal(normaliseCatalanAddress(input), want, input);
});

test("normaliseCatalanAddress leaves Catalan prefixes and lookalike words alone", () => {
  for (const s of [
    "Carrer del Rec, 22", "Avinguda Diagonal 400", "Plaça Catalunya 1", "Passeig de Gràcia 10", "Passatge de la Pau 2",
    "Travessera de Gràcia 50", "Camí Ral 3", "Via Laietana 30", "Calella", "Carrer Calella 4", "Plataner 7", "Avinyó 12",
    "Avdalia 4", "Caminos 1", "Rondalles 8", "Pla de Palau 3", "Gran Via de les Corts Catalanes 600", "Diagonal 400, Calle", "",
  ]) assert.equal(normaliseCatalanAddress(s), s);
});

test("geocode sends the normalised address to ICGC", async () => {
  install({}); // afterEach restores the real fetch
  const sent: string[] = [];
  globalThis.fetch = (async (u: string | URL | Request) => { sent.push(String(u)); return new Response('{"features":[]}'); }) as typeof fetch;
  assert.equal(await geocode("Calle del Rec, 22, Barcelona"), null);
  assert.equal(new URL(sent[0]).searchParams.get("text"), "Carrer del Rec, 22, Barcelona");
});
