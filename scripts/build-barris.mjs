// Barcelona's 73 barris as simplified WGS84 rings -> public-data/barris.json.gz.
// Source: Open Data BCN "20170706-districtes-barris" (CC BY 4.0), BarcelonaCiutat_Barris through the CKAN datastore API.
//   node scripts/build-barris.mjs [records.json]     (a saved datastore_search answer; fetched when omitted)
import { readFileSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";

const URL_ = "https://opendata-ajuntament.barcelona.cat/data/api/action/datastore_search?resource_id=b21fa550-56ea-4f4c-9adc-b8009381896e&limit=200";
const TOLERANCE_DEG = 0.00005; // about 5 m
const file = process.argv[2];
const records = (file ? JSON.parse(readFileSync(file, "utf8")) : await (await fetch(URL_, { headers: { "User-Agent": "open-data-client" } })).json()).result.records;

const off = ([x, y], [ax, ay], [bx, by]) => {
  const dx = bx - ax, dy = by - ay;
  const t = dx || dy ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy))) : 0;
  return Math.hypot(x - ax - t * dx, y - ay - t * dy);
};
const simplify = (pts) => {
  if (pts.length < 3) return pts;
  let far = 0, at = 0;
  for (let i = 1; i < pts.length - 1; i++) { const d = off(pts[i], pts[0], pts.at(-1)); if (d > far) { far = d; at = i; } }
  if (far <= TOLERANCE_DEG) return [pts[0], pts.at(-1)];
  return [...simplify(pts.slice(0, at + 1)).slice(0, -1), ...simplify(pts.slice(at))];
};
const barris = records.map((r) => ({
  name: r.nom_barri,
  // rings in order; holes and multipolygon parts are all handled by even-odd counting. A ring is split in two so that
  // simplification does not collapse it (first point = last point).
  rings: [...r.geometria_wgs84.matchAll(/\(([^()]+)\)/g)].map((m) => {
    const ring = m[1].split(",").map((p) => p.trim().split(/\s+/).map(Number));
    const mid = ring.length >> 1;
    return [...simplify(ring.slice(0, mid + 1)).slice(0, -1), ...simplify(ring.slice(mid))].map(([x, y]) => [+x.toFixed(5), +y.toFixed(5)]);
  }),
}));
const out = gzipSync(JSON.stringify({ source: "Open Data BCN, districtes i barris (CC BY 4.0)", barris }), { level: 9 });
writeFileSync(new URL("../public-data/barris.json.gz", import.meta.url), out);
console.log(`${barris.length} barris, ${out.length} bytes gzipped`);
