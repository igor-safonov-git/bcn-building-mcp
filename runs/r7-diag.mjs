// Per-case look at a ranking: node runs/r7-diag.mjs <fixtures.json> <case-id|all-misses:results.json> [--brief]
// Prints the true building's rank, score and reasons next to the top candidates. Replay cache only (set HTTP_CACHE_DIR).
import { readFileSync } from "node:fs";
const root = new URL("..", import.meta.url);
const load = (p) => import(new URL(`dist/${p}`, root));
const [file, which, flag] = process.argv.slice(2);
const cases = JSON.parse(readFileSync(file, "utf8")).cases;
const { findListing } = await load("findListing.js");
const { initNodeData } = await load("nodeData.js");
const { clearMemoryCache } = await load("cache.js");
const { fileStore, mixedHosts } = await load("replayCache.js");
const { setResponseStore } = await load("http.js");
const bench = await load("scripts/benchmark.js");
initNodeData();
setResponseStore(fileStore(process.env.HTTP_CACHE_DIR, { mode: "mixed", allowLive: mixedHosts(process.env.HTTP_CACHE_MIXED_HOSTS) }));
let ids;
if (which.startsWith("all-misses:")) ids = JSON.parse(readFileSync(which.slice(11), "utf8")).results.filter((r) => !(r.rank <= 3)).map((r) => r.id);
else ids = which.split(",");
const line = (b, tag) => `   ${tag} ${String(b.bestScore).padStart(6)} d=${String(b.distanceM ?? "?").padStart(3)} ${b.parcelRef} ${(b.address ?? "").slice(0, 28).padEnd(28)} ${b.source.padEnd(14)} ex=${b.cadastre?.examined ? 1 : 0} y=${b.cadastre?.year ?? "?"}${flag === "--brief" ? "" : "\n        " + b.reasons.map((r) => r.slice(0, 110)).join("\n        ")}`;
for (const id of ids) {
  const c = cases.find((x) => x.id === id);
  if (!c) continue;
  clearMemoryCache();
  const f = (bench.factsOf ?? ((x) => x.facts))(c);
  const r = await findListing(f, 60, 5, undefined, { enrich: true });
  const idx = r.candidates.findIndex((b) => bench.isHit(b, c.truth));
  const ref = c.truth.parcelRef.slice(0, 14);
  const { description, ...short } = f;
  console.log(`\n== ${id} [${c.category}] truth ${ref} nº${c.truth.number} rank ${idx < 0 ? "MISS" : idx + 1}/${r.candidates.length} examined=${(r.pagination?.examinedRefs ?? []).includes(ref)} pin=${r.pinQuality?.quality} cov=${r.coverage?.examined}/${r.coverage?.filtered} inRadius=${r.parcelsInRadius}`);
  console.log("   facts " + JSON.stringify(short));
  const an = r.anomalies?.find((a) => a.parcelRef === ref); if (an) console.log("   ANOMALY " + an.kind + ": " + an.why);
  const out = r.outsideRadius?.find((a) => a.parcelRef === ref); if (out) console.log("   OUTSIDE RADIUS " + JSON.stringify(out));
  r.candidates.slice(0, 3).forEach((b, i) => console.log(line(b, `#${i + 1}`)));
  if (idx >= 3) console.log(line(r.candidates[idx], `T${idx + 1}`));
}
