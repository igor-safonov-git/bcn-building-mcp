// Façade imagery links, sun / view heuristics and ICGC height grids. All network stubbed.
import { test, afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { parseViewCues, sunPosition, sunHours, analyseView, scoreView, viewerHeight, parseElevation, elevationUrl, mapillaryFacing, streetView, staticImagery, fetchHeights, HeightPoint } from "../visualMatch.js";
import { clearMemoryCache } from "../cache.js";
import { Budget } from "../http.js";
import { findListing } from "../findListing.js";
import { buildServer } from "../mcp.js";
import { install, restoreFetch, icaenRow } from "./fixtures.js";

const realFetch = globalThis.fetch;
const clearEnv = () => { delete process.env.MAPILLARY_ACCESS_TOKEN; delete process.env.GOOGLE_MAPS_API_KEY; };
beforeEach(() => { clearMemoryCache(); clearEnv(); });
afterEach(() => { globalThis.fetch = realFetch; clearEnv(); restoreFetch(); });

const LAT = 41.4, LON = 2.18;
const mLon = 111_320 * Math.cos((LAT * Math.PI) / 180);

/** Own block 16 m square & 16 m tall; 12 m street to the south, then an `opposite` m tall block; party wall to the north. */
function street(opposite: number): HeightPoint[] {
  const out: HeightPoint[] = [];
  for (let y = -45; y <= 45; y++)
    for (let x = -20; x <= 20; x++) {
      const h = y >= -8 ? 16 : y >= -20 ? 0 : opposite;
      out.push({ lon: LON + x / mLon, lat: LAT + y / 111_320, h: 30 + h });
    }
  return out;
}

test("orientation and light claims in es / ca / en", () => {
  assert.deepEqual(parseViewCues("Orientación sur, muy luminoso y vistas despejadas"), { ...parseViewCues(""), orientations: ["S"], bright: true, openViews: true });
  assert.deepEqual(parseViewCues("Orientat a sud-oest, sol de tarda").orientations, ["SW"]);
  assert.equal(parseViewCues("Sol de mañana en el salón").morningSun, true);
  assert.deepEqual(parseViewCues("South-east facing flat").orientations, ["SE"]);
  assert.equal(parseViewCues("Interior a patio de manzana").interior, true);
  assert.deepEqual(parseViewCues("Este piso está en el centro").orientations, []);
  assert.deepEqual(parseViewCues("orientación norte", "este").orientations, ["E"]); // explicit input wins
});

test("solar geometry at Barcelona's latitude", () => {
  assert.ok(Math.abs(sunPosition(-23.44, 12).altitude - 25.17) < 0.1);
  assert.ok(Math.abs(sunPosition(23.44, 12).altitude - 72.05) < 0.1);
  assert.ok(Math.abs(sunPosition(0, 12).azimuth - 180) < 0.1);
  assert.ok(sunPosition(0, 9).azimuth < 180 && sunPosition(0, 15).azimuth > 180);
  assert.ok(sunHours(180, 0).winter > 7);
  assert.equal(sunHours(0, 0).winter, 0); // north façade: no winter sun
  assert.equal(sunHours(180, 30).winter, 0); // neighbours above the winter noon sun
  assert.ok(sunHours(180, 30).summer > 0);
});

test("view profile: gap, obstruction angle and party wall from the height grid", () => {
  assert.ok(Math.abs(viewerHeight("1") - 5.5) < 1e-9);
  assert.equal(viewerHeight("bajo"), 1.5);
  const low = analyseView(street(8), LAT, LON, "3", ["S", "N"], 5)!;
  assert.equal(low.groundM, 30);
  assert.equal(low.sectors.S!.blocked, false);
  assert.ok(Math.abs(low.sectors.S!.openGapM! - 12) <= 1);
  assert.equal(low.sectors.S!.obstructionDeg, 0); // 8 m neighbour below a 3rd floor window
  assert.equal(low.sectors.N!.blocked, true);
  const tall = analyseView(street(30), LAT, LON, "1", ["S"])!;
  assert.ok(tall.sectors.S!.obstructionDeg > 55);
  assert.ok(tall.sectors.S!.hwRatio! > 2);
  assert.equal(analyseView([], LAT, LON, "1", ["S"]), undefined);
  const cues = parseViewCues("muy luminoso, vistas despejadas", "sur");
  assert.ok(scoreView(cues, low).lr > 1.5);
  assert.ok(scoreView(cues, tall).lr < 0.6);
  assert.ok(scoreView(parseViewCues("", "norte"), analyseView(street(8), LAT, LON, "3", ["N"])!).lr < 1);
});

const geojson = (pts: HeightPoint[]) => JSON.stringify({ features: pts.map((p) => ({ geometry: { coordinates: [p.lon, p.lat] }, properties: { "Elevació": String(p.h) } })) });

test("ICGC request shape and response parsing", () => {
  const u = new URL(elevationUrl(LAT, LON, 30));
  assert.equal(u.searchParams.get("REQUEST"), "GetFeatureInfo");
  assert.equal(u.searchParams.get("CRS"), "CRS:84");
  assert.equal(u.searchParams.get("RADIUS"), "30");
  const [w, so, e, n] = u.searchParams.get("BBOX")!.split(",").map(Number);
  assert.ok(Math.abs(e - w - (n - so)) < 1e-6); // square in degrees
  assert.match(u.searchParams.get("LAYERS")!, /terreny-edificis/);
  assert.deepEqual(parseElevation(geojson([{ lat: LAT, lon: LON, h: 31.5 }])), [{ lat: LAT, lon: LON, h: 31.5 }]);
  assert.deepEqual(parseElevation('{"features":[{"geometry":{"coordinates":[2,41]},"properties":{"Elevació":"-9999"}}]}'), []);
});

test("a capped (truncated) height grid is rejected, not analysed", async () => {
  const many = Array.from({ length: 5000 }, () => ({ lat: LAT, lon: LON, h: 30 }));
  globalThis.fetch = (async () => new Response(geojson(many))) as unknown as typeof fetch;
  await assert.rejects(() => fetchHeights(LAT, LON, ["S"], new Budget()), /truncated/);
});

test("imagery without keys: viewer links only, clean 'not configured', no request made", async () => {
  globalThis.fetch = (async () => { throw new Error("must not fetch"); }) as typeof fetch;
  const m = await mapillaryFacing(LAT, LON, new Budget());
  assert.equal(m.available, false);
  assert.equal(m.reason, "MAPILLARY_ACCESS_TOKEN not configured");
  assert.match(m.viewerUrl, /mapillary\.com\/app\/\?lat=41\.400000&lng=2\.180000/);
  const s = await streetView(LAT, LON, new Budget());
  assert.match(s.viewerUrl, /google\.com\/maps\/@\?api=1&map_action=pano/);
  assert.match(staticImagery(LAT, LON, "1111111DF3811A").cadastreFacadePhoto!, /1111111DF3811A/);
});

test("Mapillary: token in header only, keeps cameras facing the parcel; keys never appear in output", async () => {
  process.env.MAPILLARY_ACCESS_TOKEN = "MLY|secret";
  process.env.GOOGLE_MAPS_API_KEY = "gkey-secret";
  let auth: string | undefined;
  globalThis.fetch = (async (u: string, init?: RequestInit) => {
    if (String(u).includes("graph.mapillary.com")) {
      auth = (init!.headers as Record<string, string>).Authorization;
      assert.ok(!String(u).includes("secret"));
      const img = (id: string, dy: number, compass: number) => ({ id, geometry: { coordinates: [LON, LAT + dy / 111_320] }, compass_angle: compass });
      return new Response(JSON.stringify({ data: [img("facing", -20, 0), img("away", -20, 180), img("far", -200, 0)] }));
    }
    return new Response(JSON.stringify({ status: "OK", date: "2024-05", location: { lat: LAT - 0.0002, lng: LON } }));
  }) as unknown as typeof fetch;
  const budget = new Budget();
  const m = await mapillaryFacing(LAT, LON, budget);
  assert.equal(auth, "OAuth MLY|secret");
  assert.deepEqual(m.images!.map((i) => i.id), ["facing"]);
  const s = await streetView(LAT, LON, budget);
  assert.match(s.viewerUrl, /heading=0/);
  assert.ok(!JSON.stringify([m, s]).includes("secret"));
  assert.equal(budget.used, 2);
});

function withElevation(handler: (url: string) => Response) {
  install({ icaen: [icaenRow({ adre_a: "Carrer de HUELVA 10", numero: "10", latitud: LAT, longitud: LON, pis: "3" })] });
  const inner = globalThis.fetch;
  globalThis.fetch = (async (u: string, i?: RequestInit) => (String(u).includes("geoserveis.icgc.cat") ? handler(String(u)) : inner(u, i))) as unknown as typeof fetch;
}

test("find_listing_building scores light claims against heights and degrades cleanly when ICGC fails", async () => {
  withElevation(() => new Response(geojson(street(8))));
  const r = (await findListing({ street: "Carrer de Huelva", floor: "3", orientation: "south", description: "muy luminoso" }, 5)) as any;
  assert.equal(r.visual.candidatesElevationChecked, 1);
  assert.equal(r.candidates[0].view.sectors.S.obstructionDeg, 0);
  assert.ok(r.candidates[0].evidence.some((e: { signal: string }) => /orientation \/ light/.test(e.signal)));
  assert.ok(r.candidates[0].imagery.streetView.viewerUrl);
  clearMemoryCache();
  withElevation(() => new Response("down", { status: 500 }));
  const bad = (await findListing({ street: "Carrer de Huelva", floor: "3", orientation: "south" }, 5)) as any;
  assert.ok(bad.warnings.some((w: string) => /ICGC elevation service unavailable/.test(w)));
  assert.equal(bad.candidates[0].view, undefined);
});

test("MCP visual_building_cues", async () => {
  globalThis.fetch = (async () => new Response(geojson(street(8)))) as unknown as typeof fetch;
  const server = buildServer();
  const client = new Client({ name: "t", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const res = await client.callTool({ name: "visual_building_cues", arguments: { lat: LAT, lon: LON, floor: "3", orientation: "sur" } });
  const body = JSON.parse((res.content as { text: string }[])[0].text);
  assert.equal(body.solar[0].facing, "S");
  assert.ok(body.solar[0].directSunHours.winter > 6);
  assert.equal(body.imagery.mapillary.available, false);
  assert.equal(body.subrequestsUsed, 1);
  const none = await client.callTool({ name: "visual_building_cues", arguments: {} });
  assert.equal(none.isError, true);
  await client.close();
});
