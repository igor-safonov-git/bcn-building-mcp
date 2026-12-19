// Round 5 runner: same per-case call as dist/scripts/benchmark.js, plus every returned candidate's confidence (wrong `high`
// at any rank), whether the true parcel was examined, and summed replay-cache stats. Cases are sharded over processes.
//   HTTP_CACHE_DIR=... HTTP_CACHE_MODE=mixed node runs/r5-bench.mjs <fixtures.json> <out.json> [shards] [--top N]
// Run `npm run build` first. Each shard paces its own live Cadastre requests: use few shards when many misses are expected.
import { readFileSync, writeFileSync, rmSync } from "node:fs";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = new URL("..", import.meta.url);
const load = (p) => import(new URL(`dist/${p}`, root));
const [file, out, shardsArg = "1"] = process.argv.slice(2);
const cases = JSON.parse(readFileSync(file, "utf8")).cases;
const top = Number(process.env.R7_TOP ?? 10);

if (process.env.R5_SHARD !== undefined) {
  const fl = await load("findListing.js");
  const { findListing } = fl;
  const { initNodeData } = await load("nodeData.js");
  const { clearMemoryCache } = await load("cache.js");
  const { fileStore, mixedHosts } = await load("replayCache.js");
  const { setResponseStore } = await load("http.js");
  const bench = await load("scripts/benchmark.js");
  const { isHit } = bench;
  const factsOf = bench.factsOf ?? ((c) => c.facts); // absent in older builds
  initNodeData();
  // same store as initReplayCache builds, wrapped to remember which URLs were refused
  const store = fileStore(process.env.HTTP_CACHE_DIR, { mode: "mixed", allowLive: mixedHosts(process.env.HTTP_CACHE_MIXED_HOSTS), gapMs: Number(process.env.R7_CADASTRE_GAP_MS ?? 400) });
  const missed = [];
  setResponseStore({ ...store, get: (url) => { try { return store.get(url); } catch (e) { missed.push(url); throw e; } } });
  const i = Number(process.env.R5_SHARD), n = Number(shardsArg);
  const results = [];
  let blocked = false;
  for (let k = i; k < cases.length; k += n) {
    // The Cadastre has an hourly request limit and answers HTTP 403 beyond it: asking on only prolongs the block.
    if (blocked) { results.push({ k, id: cases[k].id, category: cases[k].category, error: "not run: the Cadastre answered HTTP 403 (hourly limit)", candidates: [] }); continue; }
    const c = cases[k];
    clearMemoryCache();
    try {
      const r = await findListing(factsOf(c), top, 5, undefined, { enrich: true });
      if (store.stats.liveCadastreFetches > 0 && r.warnings.some((w) => /HTTP 403 from ovc\.catastro/.test(w))) blocked = true;
      const idx = r.candidates.findIndex((b) => isHit(b, c.truth));
      // One address can span two parcels: a candidate with the truth's house number on the listed street is the same address.
      const toks = c.facts.street ? fl.streetTokens(c.facts.street) : [];
      const sameAddress = (b) => toks.length > 0 && !!c.truth.number && !!b.address && fl.normNumber(b.number) === fl.normNumber(c.truth.number)
        && toks.every((t) => b.address.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase().includes(t));
      const idxAddr = r.candidates.findIndex((b) => isHit(b, c.truth) || sameAddress(b));
      const ref = c.truth.parcelRef?.slice(0, 14).toUpperCase();
      results.push({
        k, id: c.id, category: c.category, rank: idx < 0 ? undefined : idx + 1, rankAddr: idxAddr < 0 ? undefined : idxAddr + 1,
        examined: (r.pagination?.examinedRefs ?? []).some((x) => x.toUpperCase() === ref),
        anomaly: r.anomalies?.find((a) => a.parcelRef.toUpperCase() === ref)?.why,
        pin: r.pinQuality?.quality, pinKind: r.query?.pinKind, snapped: r.pinQuality?.snappedLikely, inRadius: r.parcelsInRadius, filtered: r.coverage?.filtered, nExamined: r.coverage?.examined,
        candidates: r.candidates.map((b) => ({ ref: b.parcelRef, hit: isHit(b, c.truth), conf: b.confidence, score: b.bestScore, d: b.distanceM, ex: b.cadastre?.examined ? 1 : 0, src: b.source, ...(process.env.R7_TOP ? { why: b.reasons.map((x) => x.slice(0, 90)) } : {}) })),
        warnings: r.warnings.filter((w) => /fail|not in|replay|budget/i.test(w)).map((w) => w.slice(0, 200)),
      });
    } catch (e) {
      results.push({ k, id: c.id, category: c.category, error: e.message, candidates: [] });
    }
  }
  writeFileSync(`${out}.shard${i}`, JSON.stringify({ results, stats: store.stats, missed }));
} else {
  const n = Number(shardsArg);
  await Promise.all(Array.from({ length: n }, (_, i) => new Promise((res, rej) => {
    fork(fileURLToPath(import.meta.url), [file, out, String(n)], { env: { ...process.env, R5_SHARD: String(i) } })
      .on("exit", (code) => (code ? rej(new Error(`shard ${i} exit ${code}`)) : res()));
  })));
  const results = [], stats = {}, missed = [];
  for (let i = 0; i < n; i++) {
    const s = JSON.parse(readFileSync(`${out}.shard${i}`, "utf8"));
    results.push(...s.results);
    missed.push(...s.missed);
    for (const [key, v] of Object.entries(s.stats ?? {})) stats[key] = (stats[key] ?? 0) + v;
    rmSync(`${out}.shard${i}`);
  }
  results.sort((a, b) => a.k - b.k);
  const N = results.length;
  const within = (m) => results.filter((r) => r.rank && r.rank <= m).length;
  const mrr = results.reduce((a, r) => a + (r.rank ? 1 / r.rank : 0), 0) / N;
  const reached = results.filter((r) => r.examined || r.rank);
  const summary = {
    file, cases: N, errors: results.filter((r) => r.error).length, top1: within(1), top3: within(3), top5: within(5), top10: within(10), mrr: +mrr.toFixed(4),
    top3SameAddress: results.filter((r) => r.rankAddr && r.rankAddr <= 3).length,
    wrongHighRank1: results.filter((r) => r.candidates[0]?.conf === "high" && !r.candidates[0].hit).length,
    wrongHighAnyRank: results.reduce((a, r) => a + r.candidates.filter((c) => c.conf === "high" && !c.hit).length, 0),
    high: results.filter((r) => r.candidates[0]?.conf === "high").length,
    examined: results.filter((r) => r.examined).length, reached: reached.length,
    mrrAmongReached: +(reached.reduce((a, r) => a + (r.rank ? 1 / r.rank : 0), 0) / reached.length).toFixed(4),
    byCategory: Object.fromEntries([...new Set(results.map((r) => r.category))].map((cat) => {
      const rs = results.filter((r) => r.category === cat);
      return [cat, { n: rs.length, top1: rs.filter((r) => r.rank === 1).length, top3: rs.filter((r) => r.rank <= 3).length, reached: rs.filter((r) => r.examined || r.rank).length }];
    })),
  };
  writeFileSync(out, JSON.stringify({ summary, replayCache: stats, missedUrls: missed, results }, null, 1));
  console.log(JSON.stringify({ ...summary, byCategory: undefined, replay: stats, missedHosts: missed.reduce((a, u) => ((a[new URL(u).hostname] = (a[new URL(u).hostname] ?? 0) + 1), a), {}) }));
}
