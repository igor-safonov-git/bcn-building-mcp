#!/usr/bin/env node
// CLI: find which building a listing is in.
//
//   npx tsx src/cli.ts --street "Carrer de Pallars" --city Barcelona \
//       --area 82 --floor 3 --year 1968 --letter E --kwh 187.4
//   node dist/cli.js ... --json
import { parseArgs } from "node:util";
import { findListing, ListingFacts } from "./findListing.js";
import { explicitPoi } from "./poi.js";
import { initNodeData } from "./nodeData.js";

const { values: v } = parseArgs({
  options: {
    cert: { type: "string" },
    street: { type: "string" },
    city: { type: "string" },
    lat: { type: "string" },
    lon: { type: "string" },
    radius: { type: "string" },
    exclude: { type: "string" },
    postcode: { type: "string" },
    area: { type: "string" },
    usable: { type: "string" },
    "area-type": { type: "string", default: "built" },
    floor: { type: "string" },
    year: { type: "string" },
    letter: { type: "string" },
    kwh: { type: "string" },
    co2: { type: "string" },
    from: { type: "string" },
    to: { type: "string" },
    fuel: { type: "string" },
    elevator: { type: "string" },
    terrace: { type: "boolean", default: false },
    duplex: { type: "boolean", default: false },
    shop: { type: "string" },
    description: { type: "string" },
    near: { type: "string", multiple: true },
    "avoid-tourist": { type: "boolean", default: false },
    "allow-tourist": { type: "boolean", default: false }, // the default now; still accepted
    orientation: { type: "string" },
    fee: { type: "string" },
    "no-widen": { type: "boolean", default: false },
    top: { type: "string", default: "10" },
    json: { type: "boolean", default: false },
    help: { type: "boolean", short: "h" },
  },
});

if (v.help || (!v.cert && !v.street && !(v.lat && v.lon) && !v.kwh && !v.co2)) {
  console.log(`Usage: find-listing (--cert <ICAEN num_cas> | --street "<street>" | --lat 41.41 --lon 2.18 [--radius 150] | --kwh 187.4 and/or --co2 41.2) [--exclude 12,14B] [--city Barcelona] [--postcode 08018] [--area 82 --area-type built|useful] [--usable 75]
  [--floor 3|bajo|principal|atico] [--year 1968] [--letter E] [--kwh 187.4] [--co2 41.2]
  [--from 100 --to 140] [--top 10] [--json]
  [--fuel gas|electricity|gasoil|biomass|solar] [--elevator yes|no] [--terrace] [--duplex] [--shop bakery|pharmacy|...]
  [--description "text with '2 min from Verdaguer', 'near Sagrada Família'"] [--near "Verdaguer:2"]  (name[:minutes], repeatable)
  [--avoid-tourist]   (down-rank buildings with registered tourist flats; by default they are only reported)
  [--orientation south|SE|...] [--fee 90 (monthly community fee, EUR)] [--no-widen (keep 150 m even for a snapped pin)]

The more listing facts you give, the sharper the ranking. kWh/m² and CO₂ values
from the listing's energy label are the strongest signals (near-unique).`);
  process.exit(v.help ? 0 : 1);
}

const n = (s?: string) => (s === undefined ? undefined : Number(s.replace(",", ".")));
const facts: ListingFacts = {
  certNumber: v.cert,
  street: v.street,
  municipality: v.city,
  lat: n(v.lat),
  lon: n(v.lon),
  radiusM: n(v.radius),
  excludeNumbers: v.exclude?.split(",").map((x) => x.trim()).filter(Boolean),
  postalCode: v.postcode,
  areaM2: n(v.area),
  usableM2: n(v.usable),
  areaType: v["area-type"] === "useful" ? "useful" : "built",
  floor: v.floor,
  yearBuilt: n(v.year),
  energyLetter: v.letter,
  energyKwhM2: n(v.kwh),
  co2KgM2: n(v.co2),
  numberFrom: n(v.from),
  numberTo: n(v.to),
  heatingFuel: v.fuel,
  hasElevator: v.elevator === undefined ? undefined : /^(y|yes|si|sí|true|1)$/i.test(v.elevator),
  hasTerrace: v.terrace || undefined,
  isDuplex: v.duplex || undefined,
  groundFloorShop: v.shop,
  description: v.description,
  poiConstraints: v.near?.map((s) => { const [name, min] = s.split(":"); return explicitPoi(name, min ? Number(min) : undefined); }),
  avoidTouristFlats: v["avoid-tourist"] || undefined,
  orientation: v.orientation,
  communityFeeEur: n(v.fee),
  widenSnappedPin: !v["no-widen"],
};

initNodeData();

const r = await findListing(facts, Number(v.top));
if (v.json) {
  console.log(JSON.stringify(r, null, 2));
} else {
  if ("certificatesOnStreet" in r) {
    console.log(`Certificates on street: ${r.certificatesOnStreet}`);
    console.log(`Street names matched: ${r.streetNamesMatched.join(" | ")}`);
    console.log(`Postcodes on street: ${r.postcodesOnStreet.join(", ")}`);
  } else if ("certificatesMatched" in r) {
    console.log(`Mode: ${r.mode}  certificates matched: ${r.certificatesMatched}${"buildingsMatched" in r ? `  buildings: ${r.buildingsMatched}  scope: ${r.scope}` : ""}`);
  } else {
    console.log(`Certificates in radius: ${r.certificatesInRadius}  parcels in radius: ${r.parcelsInRadius}  examined: ${r.parcelsExamined}`);
  }
  console.log(`Subrequests used: ${r.subrequestsUsed}/${r.subrequestBudget}`);
  r.warnings.forEach((w) => console.log(`! ${w}`));
  console.log("");
  r.candidates.forEach((b, i) => {
    console.log(`${i + 1}. ${b.address ?? "No. " + b.number}  [${b.confidence}] score ${b.bestScore}${b.distanceM !== undefined ? `  ${b.distanceM} m` : ""}  ${b.parcelRef ?? ""}  ${b.postalCode ?? ""}${b.cadastreYear ? `  Cadastre ${b.cadastreYear}` : ""}${b.probability !== undefined ? `  share=${b.probability}` : ""}`);
    if (b.reasons?.length) console.log(`     ${b.reasons.join("; ")}`);
    b.yearFlags?.forEach((f) => console.log(`     ⚠ ${f}`));
    for (const m of b.matches) {
      const c = m.cert;
      console.log(`     ${c.floor ?? "?"}-${c.door ?? "?"}  ${c.areaM2 ?? "?"} m²  ${c.yearBuilt ?? "?"}  ${c.energyLetter ?? "?"} ${c.energyKwhM2 ?? ""} kWh  → ${m.reasons.join(", ")}`);
    }
    if (b.facadePhoto) console.log(`     façade photo: ${b.facadePhoto}`);
  });
  console.log(`\n${r.note}`);
}
