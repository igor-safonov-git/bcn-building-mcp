// Every building of Barcelona, one compact row per parcel -> public-data/parcels-summary.json.gz (read by src/parcelsSummary.ts).
// Source: Dirección General del Catastro, INSPIRE ATOM "Buildings", municipality 08900 (CC BY 4.0).
//   npm run build && node scripts/build-parcels-summary.mjs [--zip /tmp/A.ES.SDGC.BU.08900.zip]   (downloaded there when absent)
// The GML files are far too large to hold in memory (buildingpart ≈ 815 MB), so they are streamed out of `unzip -p`.
import { spawn } from "node:child_process";
import { createWriteStream, existsSync, renameSync, writeFileSync } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";
import { fromUtm } from "../dist/geo.js";

const ZIP_URL = "https://www.catastro.hacienda.gob.es/INSPIRE/Buildings/08/08900-BARCELONA/A.ES.SDGC.BU.08900.zip";
const zip = parseArgs({ options: { zip: { type: "string", default: "/tmp/A.ES.SDGC.BU.08900.zip" } } }).values.zip;

if (!existsSync(zip)) {
  console.log(`downloading ${ZIP_URL}`);
  const r = await fetch(ZIP_URL, { headers: { "User-Agent": "open-data-client" } });
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${ZIP_URL}`);
  await pipeline(Readable.fromWeb(r.body), createWriteStream(`${zip}.part`));
  renameSync(`${zip}.part`, zip);
}

/** Calls `onBlock` with the text of every <gml:featureMember> of one zip entry. */
async function eachFeature(entry, onBlock) {
  const child = spawn("unzip", ["-p", zip, entry], { stdio: ["ignore", "pipe", "inherit"] });
  const exit = new Promise((resolve, reject) => { child.on("error", reject); child.on("close", resolve); });
  child.stdout.setEncoding("latin1"); // the files declare ISO-8859-1
  let buf = "";
  for await (const chunk of child.stdout) {
    buf += chunk;
    const blocks = buf.split("</gml:featureMember>");
    buf = blocks.pop();
    blocks.forEach(onBlock);
  }
  const code = await exit;
  if (code !== 0) throw new Error(`unzip ${entry} exited with ${code}`);
}

const num = (block, name) => {
  const m = new RegExp(`<bu-ext2d:${name}>(\\d+)</bu-ext2d:${name}>`).exec(block);
  return m ? +m[1] : 0;
};
/** UTM [minX, minY, maxX, maxY] of a building: its gml:Envelope, else its outline. */
function utmBox(block) {
  const lo = /<gml:lowerCorner>\s*([\d.]+)\s+([\d.]+)/.exec(block);
  const up = /<gml:upperCorner>\s*([\d.]+)\s+([\d.]+)/.exec(block);
  if (lo && up) return [+lo[1], +lo[2], +up[1], +up[2]];
  const box = [Infinity, Infinity, -Infinity, -Infinity];
  for (const m of block.matchAll(/<gml:posList[^>]*>([^<]+)</g)) {
    const n = m[1].trim().split(/\s+/).map(Number);
    for (let i = 0; i + 1 < n.length; i += 2) {
      box[0] = Math.min(box[0], n[i]); box[1] = Math.min(box[1], n[i + 1]);
      box[2] = Math.max(box[2], n[i]); box[3] = Math.max(box[3], n[i + 1]);
    }
  }
  return Number.isFinite(box[0]) ? box : undefined;
}

const rows = new Map(); // ref14 -> row
const uses = [];
const bounds = { south: 90, west: 180, north: -90, east: -180 };
let skipped = 0;

await eachFeature("A.ES.SDGC.BU.08900.building.gml", (block) => {
  if (!block.includes("<bu-ext2d:Building ")) return;
  const ref = /gml:id="ES\.SDGC\.BU\.([0-9A-Z]{14})"/.exec(block)?.[1];
  const box = utmBox(block);
  if (!ref || !box) { skipped++; return; }
  const [x0, y0, x1, y1] = box;
  const corners = [fromUtm(x0, y0), fromUtm(x0, y1), fromUtm(x1, y0), fromUtm(x1, y1)];
  const south = Math.min(...corners.map((c) => c[0])), north = Math.max(...corners.map((c) => c[0]));
  const west = Math.min(...corners.map((c) => c[1])), east = Math.max(...corners.map((c) => c[1]));
  bounds.south = Math.min(bounds.south, south); bounds.north = Math.max(bounds.north, north);
  bounds.west = Math.min(bounds.west, west); bounds.east = Math.max(bounds.east, east);
  const year = +(/<bu-core2d:beginning>(\d{4})/.exec(block)?.[1] ?? 0);
  const area = /<bu-ext2d:value[^>]*>([\d.]+)<\/bu-ext2d:value>/.exec(block)?.[1];
  const use = /<bu-ext2d:currentUse>([^<]+)</.exec(block)?.[1].trim();
  if (use && !uses.includes(use)) uses.push(use);
  const e6 = (v) => Math.round(v * 1e6);
  rows.set(ref, [
    ref, e6((south + north) / 2), e6((west + east) / 2), e6((north - south) / 2), e6((east - west) / 2),
    year > 1000 ? year : 0, 0, num(block, "numberOfDwellings"), area ? Math.round(+area) : 0, use ? uses.indexOf(use) : -1,
  ]);
});

let parts = 0, orphans = 0;
await eachFeature("A.ES.SDGC.BU.08900.buildingpart.gml", (block) => {
  const ref = /gml:id="ES\.SDGC\.BU\.([0-9A-Z]{14})_part/.exec(block)?.[1];
  if (!ref) return;
  parts++;
  const row = rows.get(ref);
  if (!row) { orphans++; return; }
  row[6] = Math.max(row[6], num(block, "numberOfFloorsAboveGround"));
});

const p = [...rows.values()].sort((a, b) => a[1] - b[1] || a[2] - b[2] || a[0].localeCompare(b[0]));
const round = (v, f) => f(v * 1e6) / 1e6;
const out = gzipSync(JSON.stringify({
  v: 1,
  source: "Dirección General del Catastro, INSPIRE Buildings 08900 (CC BY 4.0)",
  bounds: { south: round(bounds.south, Math.floor), west: round(bounds.west, Math.floor), north: round(bounds.north, Math.ceil), east: round(bounds.east, Math.ceil) },
  uses,
  p,
}), { level: 9 });
writeFileSync(new URL("../public-data/parcels-summary.json.gz", import.meta.url), out);
console.log(`${p.length} parcels (${skipped} skipped), ${parts} building parts (${orphans} without a building), ` +
  `${p.filter((r) => r[6]).length} with floors, ${out.length} bytes gzipped`);
