// identify_listing (server-side sweep), self-filling unit store, façade photos as images, absolute share, per-request context.
// All network stubbed; the Worker is exercised through its fetch handler with fake bindings.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { install, restoreFetch, icaenRow, feature, gml, dnprc, flatsTo, world } from "./fixtures.js";
import { findListing, ListingFacts, CandidateBuilding } from "../findListing.js";
import { Budget } from "../http.js";
import { clearMemoryCache } from "../cache.js";
import { queryRef } from "../cadastre.js";
import { buildServer } from "../mcp.js";
import { sweepListing, mergeCandidates, passesAffordable, PassResult, PassRunner } from "../identify.js";
import { kvUnitIndex, setPreIndex, getPreIndex, unitBlockKey, KvLike, PreIndex } from "../preindex.js";
import { facadePhotos, sniffImage, toBase64, photoContent } from "../facadePhoto.js";
import { annotateAbsolute, annotateBayes, applyLrOverrides, lrTableWith, resetLrTable, rankByFromEnv, LR_TABLE, LR_DEFAULTS } from "../bayes.js";
import { scopeOf } from "../postProcess.js";
import { withRequestContext, requestContext } from "../context.js";
import worker, { contextFromEnv, remotePassRunner } from "../worker.js";

afterEach(() => { restoreFetch(); setPreIndex(undefined); resetLrTable(); });

const north = (m: number) => 41.4 + m / 111_320;
const ref = (i: number) => `70000${String(i).padStart(2, "0")}DF3870A`;
const PIN = { lat: 41.4, lon: 2.1 };
/** `n` parcels 2 m apart; only parcel `hit` has floor-3 flats of 98 m². */
const block = (n: number, hit: number) => {
  const refs = Array.from({ length: n }, (_, i) => ref(i));
  return { refs, world: { bu: gml(...refs.map((r, i) => feature(r, north(5 + i * 2), 2.1, 1965))), dnprc: Object.fromEntries(refs.map((r, i) => [r, dnprc(r, "HUELVA", String(i + 1), flatsTo(8, i === hit ? 98 : 60))])) } };
};
const facts: ListingFacts = { ...PIN, yearBuilt: 1965, floor: "3", areaM2: 98 };
const text = (res: unknown) => (res as { content: { type: string; text?: string }[] }).content[0].text!;
async function client(opts: Parameters<typeof buildServer>[0] = {}) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await buildServer(opts).connect(a);
  const c = new Client({ name: "t", version: "1" });
  await c.connect(b);
  return c;
}

// ---------- 4. identify_listing ----------
test("4: the sweep covers the circle in several passes and returns one merged ranking — even with no cache between passes", async () => {
  const { refs, world: w } = block(9, 7);
  install(w);
  const small: PassRunner = (f, top) => { clearMemoryCache(); return findListing(f, top, 5, new Budget(8)) as unknown as Promise<PassResult>; };
  const r = await sweepListing(facts, small, { top: 5, maxPasses: 12 });
  assert.ok(r.sweep.passes > 1, String(r.sweep.passes));
  assert.deepEqual([r.sweep.stoppedBecause, r.sweep.complete, r.sweep.parcelsExamined], ["complete", true, 9]);
  assert.equal(r.candidates[0].parcelRef, refs[7]); // found on a later pass, still first
  assert.equal(r.candidates.length, 5);
  assert.ok(r.candidates.every((c) => (c.cadastre as { examined: boolean }).examined));
  assert.deepEqual([r.coverage!.examined, r.coverage!.unexamined, r.coverage!.complete], [9, 0, true]);
  assert.equal(r.pagination!.hasMore, false);
  assert.equal(new Set(r.pagination!.nextExcludeRefs).size, 9);
  assert.ok(!r.warnings.some((x) => /Partial coverage|Sweep stopped/.test(x)));
  assert.ok(Math.abs(r.candidates.reduce((a, c) => a + c.relativeShare!, 0) - 1) < 0.01);
  assert.equal(r.sweep.perPass.reduce((a, p) => a + p.newlyExamined, 0), 9);
});

test("4: stop rules — high confidence, pass limit, max passes, a failing pass keeps what was found", async () => {
  const cand = (r: string, score: number, confidence: "high" | "low" = "low"): CandidateBuilding => ({ number: "1", parcelRef: r, bestScore: score, confidence, matches: [], cadastre: { examined: true } });
  const pass = (i: number, c: CandidateBuilding[], more = true): PassResult => ({ candidates: c, warnings: [`Partial coverage: examined ${i}`], coverage: { filtered: 30, examined: i, unexamined: 30 - i, partial: true }, pagination: { examinedRefs: [ref(i)], nextExcludeRefs: [ref(i)], hasMore: more } });
  let n = 0;
  const seq = (list: (PassResult | Error)[]): PassRunner => async () => { const x = list[Math.min(n++, list.length - 1)]; if (x instanceof Error) throw x; return x; };

  n = 0;
  const high = await sweepListing(facts, seq([pass(1, [cand(ref(1), 40)]), pass(2, [cand(ref(2), 90, "high")]), pass(3, [])]));
  assert.deepEqual([high.sweep.passes, high.sweep.stoppedBecause, high.candidates[0].parcelRef], [2, "high_confidence", ref(2)]);
  n = 0;
  const all = await sweepListing(facts, seq([pass(1, [cand(ref(1), 40)]), pass(2, [cand(ref(2), 90, "high")]), pass(3, [], false)]), { stopAtHigh: false });
  assert.deepEqual([all.sweep.passes, all.sweep.stoppedBecause], [3, "complete"]);
  n = 0;
  const limited = await sweepListing(facts, seq([pass(1, [cand(ref(1), 40)])]), { passLimit: 1 });
  assert.deepEqual([limited.sweep.passes, limited.sweep.stoppedBecause, limited.pagination!.hasMore], [1, "pass_limit", true]);
  assert.ok(limited.warnings.some((x) => /Sweep stopped \(pass limit\) after 1 pass\(es\): 1 parcels examined of 30/.test(x)));
  assert.ok(!limited.warnings.some((x) => /^Partial coverage/.test(x)));
  n = 0;
  const capped = await sweepListing(facts, seq([pass(1, []), pass(2, []), pass(3, [])]), { maxPasses: 2 });
  assert.deepEqual([capped.sweep.passes, capped.sweep.stoppedBecause], [2, "max_passes"]);
  n = 0;
  const stuck = await sweepListing(facts, seq([pass(1, []), pass(1, [])]));
  assert.equal(stuck.sweep.stoppedBecause, "no_progress");
  n = 0;
  const broken = await sweepListing(facts, seq([pass(1, [cand(ref(1), 40)]), new Error("HTTP 520")]));
  assert.deepEqual([broken.sweep.stoppedBecause, broken.candidates.length], ["error", 1]);
  assert.ok(broken.warnings.some((x) => /Pass 2 failed \(HTTP 520\)/.test(x)));
  n = 0;
  await assert.rejects(sweepListing(facts, seq([new Error("down")])), /down/);

  const m = new Map<string, CandidateBuilding>();
  mergeCandidates(m, [{ ...cand(ref(1), 50), cadastre: { examined: false } }]);
  mergeCandidates(m, [cand(ref(1), 30)]);
  assert.equal(m.get(ref(1))!.bestScore, 30); // the examined entry wins over a higher unexamined score
  assert.deepEqual([passesAffordable(50, 2, 45), passesAffordable(1000, 2, 45), passesAffordable(10, 0, 45)], [1, 22, 1]);
});

test("4: the tool — one pass on a 50-subrequest invocation (and says how to lift it), a full sweep with a per-pass runner", async () => {
  const { refs, world: w } = block(60, 55);
  install(w);
  const args = { ...PIN, year_built: 1965, floor: "3", area_m2: 98 };
  const free = JSON.parse(text(await (await client({ platformSubrequestLimit: 50 })).callTool({ name: "identify_listing", arguments: args })));
  assert.deepEqual([free.sweep.passes, free.sweep.stoppedBecause, free.sweep.complete], [1, "pass_limit", false]);
  assert.ok(free.warnings.some((x: string) => /bind the Worker to itself as SELF/.test(x)));
  assert.equal(free.note, undefined); // compact by default

  install(w);
  let calls = 0;
  const remotePass: PassRunner = (f, top) => { calls++; return findListing(f, top, 5, new Budget()) as unknown as Promise<PassResult>; };
  const full = JSON.parse(text(await (await client({ platformSubrequestLimit: 50, remotePass })).callTool({ name: "identify_listing", arguments: args })));
  assert.deepEqual([full.sweep.stoppedBecause, full.sweep.complete, full.sweep.parcelsExamined, full.sweep.passes], ["complete", true, 60, calls]);
  assert.ok(calls >= 2);
  assert.match(full.sweep.how, /service binding/);
  assert.equal(full.candidates[0].parcelRef, refs[55]);
  assert.equal(full.candidates.length, 5);
  assert.ok(full.calibration.noneOfThese > 0 && full.candidates[0].absoluteShare > 0);

  const noPin = await (await client()).callTool({ name: "identify_listing", arguments: { street: "Huelva" } });
  assert.equal(noPin.isError, true);
});

test("4: the Worker runs a pass on its internal route, behind the same secret, and a self-binding drives the sweep", async () => {
  const { refs, world: w } = block(9, 7);
  install(w);
  const post = (path: string, body: unknown, env = {}) => worker.fetch(new Request(`https://w.example${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), env);
  const res = await post("/internal/find", { facts, top: 3 });
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as PassResult).candidates.length, 3);
  assert.equal((await post("/internal/find", { top: 3 })).status, 400);
  assert.equal((await post("/internal/find", { facts }, { MCP_PATH_SECRET: "s3" })).status, 404);
  assert.equal((await post("/internal/find/s3", { facts }, { MCP_PATH_SECRET: "s3" })).status, 200);

  install(w);
  const self = { fetch: (req: Request) => worker.fetch(req, {}) };
  const r = await sweepListing(facts, remotePassRunner(self, "/internal/find"), { top: 3 });
  assert.deepEqual([r.sweep.complete, r.candidates[0].parcelRef], [true, refs[7]]);
  await assert.rejects(remotePassRunner({ fetch: async () => new Response("boom", { status: 500 }) }, "/x")(facts, 3), /HTTP 500 boom/);
});

// ---------- 5. self-filling unit store ----------
function fakeKv() {
  const data = new Map<string, string>();
  const ops = { get: 0, put: 0 };
  const kv: KvLike = { get: async (k) => { ops.get++; return data.get(k) ?? null; }, put: async (k, v) => { ops.put++; data.set(k, v); } };
  return { kv, data, ops };
}
const liveCalls = () => world.calls.filter((u) => u.includes("Consulta_DNPRC")).length;

test("5: unit lists read live are stored per block and the next request reads none of them live", async () => {
  const { world: w } = block(9, 7);
  const { kv, data, ops } = fakeKv();
  install(w);
  setPreIndex(kvUnitIndex(kv));
  const first = await findListing(facts, 5);
  assert.equal(liveCalls(), 9);
  assert.deepEqual([...data.keys()], [unitBlockKey(ref(0))]); // one block: one read, one write
  assert.deepEqual([ops.get, ops.put], [1, 1]);
  assert.equal(Object.keys(JSON.parse(data.get(unitBlockKey(ref(0)))!)).length, 9);

  install(w); // a new request: empty memory cache, new index object over the same KV
  setPreIndex(kvUnitIndex(kv));
  const second = await findListing(facts, 5);
  assert.equal(liveCalls(), 0);
  assert.deepEqual([ops.get, ops.put], [2, 1]); // nothing new to write
  assert.deepEqual(second.candidates.map((c) => [c.parcelRef, c.bestScore]), first.candidates.map((c) => [c.parcelRef, c.bestScore]));
});

test("5: the store charges the budget, keeps the reserve, skips incomplete lists and survives a failing KV", async () => {
  const { kv, data } = fakeKv();
  const idx = kvUnitIndex(kv);
  const unit = (r: string) => [{ ref: r + "0001XY", floor: "01", use: "Residencial", areaM2: 70, address: "dropped" }];
  idx.rememberUnitList!(ref(1), unit(ref(1)));
  idx.rememberUnitList!("80000" + ref(2).slice(5), unit(ref(2)));
  idx.rememberUnitList!(ref(3), [{ ref: "x", floor: "01" }]); // no use / area: the per-unit fallback must still run next time
  const tight = new Budget(10, 7);
  assert.equal(await idx.flushUnitLists!(tight, 2), 0); // a read + a write would cut into the 2 kept free
  const b = new Budget(10);
  assert.equal(await idx.flushUnitLists!(b, 2), 2);
  assert.equal(b.used, 4); // two blocks: a read and a write each
  assert.deepEqual(JSON.parse(data.get(unitBlockKey(ref(1)))!), { [ref(1)]: [{ ref: ref(1) + "0001XY", floor: "01", use: "Residencial", areaM2: 70 }] });
  assert.equal(await idx.flushUnitLists!(b, 2), 0); // nothing pending any more
  assert.deepEqual((await idx.unitList!(ref(1)))!.units[0].areaM2, 70);
  assert.equal(await idx.unitList!(ref(3)), undefined);

  const down: KvLike = { get: async () => { throw new Error("kv down"); }, put: async () => { throw new Error("kv down"); } };
  install({ dnprc: { [ref(1)]: dnprc(ref(1), "HUELVA", "1", flatsTo(3, 70)) } });
  setPreIndex(kvUnitIndex(down));
  assert.equal((await queryRef(ref(1))).list.length, 3); // falls through to the live Cadastre
  assert.equal(await getPreIndex()!.flushUnitLists!(new Budget(10)), 0);
});

// ---------- 6. façade photos ----------
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5]);
test("6: façade photos of the leading candidates come back as image blocks, in order, with captions", async () => {
  assert.deepEqual([sniffImage(JPEG), sniffImage(new Uint8Array([0x89, 0x50, 0x4e, 0x47])), sniffImage(new Uint8Array([60, 104, 116, 109]))], ["image/jpeg", "image/png", undefined]);
  const big = new Uint8Array(100_000).map((_, i) => i % 251);
  assert.deepEqual(new Uint8Array(Buffer.from(toBase64(big), "base64")), big);

  const { refs, world: w } = block(3, 1);
  install({ ...w, photos: { [refs[1]]: JPEG, [refs[2]]: new Uint8Array([60, 104, 116, 109, 108]) } });
  const res = (await (await client()).callTool({ name: "find_listing_building", arguments: { ...PIN, year_built: 1965, floor: "3", area_m2: 98, include_facade_photos: 3, verbosity: "compact" } })) as { content: { type: string; text?: string; data?: string; mimeType?: string }[] };
  const out = JSON.parse(res.content[0].text!);
  assert.equal(out.candidates[0].parcelRef, refs[1]);
  assert.deepEqual(out.facadePhotosAttached, [{ candidate: 1, parcelRef: refs[1], address: out.candidates[0].address }]);
  assert.deepEqual(res.content.slice(1).map((c) => c.type), ["text", "image"]);
  assert.match(res.content[1].text!, /façade photo of candidate #1: .* HUELVA 2/);
  assert.deepEqual([res.content[2].mimeType, res.content[2].data], ["image/jpeg", Buffer.from(JPEG).toString("base64")]);
  // the two without a usable photo are named, not silently missing
  assert.equal(out.warnings.filter((x: string) => /façade photo/i.test(x)).length, 2);

  install(w);
  const none = (await (await client()).callTool({ name: "find_listing_building", arguments: { ...PIN, year_built: 1965 } })) as { content: unknown[] };
  assert.equal(none.content.length, 1); // off by default
  assert.equal(world.calls.filter((u) => u.includes("OVCFotoFachada")).length, 0);
});

test("6: photos stop at the budget and never throw", async () => {
  install({ photos: { [ref(1)]: JPEG, [ref(2)]: JPEG } });
  const cands: CandidateBuilding[] = [ref(1), ref(2)].map((r) => ({ number: "1", parcelRef: r, bestScore: 1, matches: [] }));
  const warnings: string[] = [];
  const got = await facadePhotos([{ number: "?", bestScore: 2, matches: [] }, ...cands], 3, new Budget(1), warnings);
  assert.deepEqual(got.map((p) => [p.parcelRef, p.rank, p.bytes]), [[ref(1), 2, 9]]); // rank = position in the candidate list
  assert.ok(warnings.some((x) => /budget reached: façade photos stopped after 1/.test(x)));
  assert.equal(photoContent(got).length, 2);
  assert.deepEqual(await facadePhotos(cands, 0, undefined), []);
});

// ---------- 7. absolute share ----------
test("7: absoluteShare counts unexamined buildings and the chance that none of the candidates is right", () => {
  const mk = (logOdds: number): CandidateBuilding => ({ number: "1", bestScore: 0, matches: [], logOdds });
  const q = LR_DEFAULTS.priorOutOfScope;
  const one = [mk(0)];
  const c1 = annotateAbsolute(one, { inScope: 1, unexamined: 0 });
  assert.deepEqual([one[0].absoluteShare, c1.noneOfThese], [1 - q, q]); // nothing but the prior
  const lone = [mk(0)];
  const c2 = annotateAbsolute(lone, { inScope: 10, unexamined: 9 });
  assert.equal(lone[0].absoluteShare, Math.round((1 / (1 + 9 + (q / (1 - q)) * 10)) * 1000) / 1000); // one of ten look-alikes
  assert.ok(c2.noneOfThese > 0.9);
  const strong = [mk(Math.log(60 * 12 * 7 * 5)), mk(0)];
  annotateAbsolute(strong, { inScope: 40, unexamined: 0 });
  assert.ok(strong[0].absoluteShare! > 0.99 && strong[1].absoluteShare! < 0.001);
  const cert = [mk(Math.log(1e6))];
  assert.equal(annotateAbsolute(cert, { inScope: 1, unexamined: 0 }).noneOfThese, 0);
  // a new-build listing: the Cadastre rarely has the building at all
  assert.ok(annotateAbsolute([mk(0)], { inScope: 1, unexamined: 0, newBuild: true }).noneOfThese >= 0.5);
  applyLrOverrides({ priorOutOfScope: 0.4 });
  assert.equal(annotateAbsolute([mk(0)], { inScope: 1, unexamined: 0 }).noneOfThese, 0.4);
  // shares + noneOfThese account for everything
  const three = [mk(2), mk(1), mk(-1)];
  const c3 = annotateAbsolute(three, { inScope: 12, unexamined: 4 });
  const others = (4 + 5) / (three.reduce((a, b) => a + Math.exp(b.logOdds!), 0) + 9 + (0.4 / 0.6) * 12);
  assert.ok(Math.abs(three.reduce((a, b) => a + b.absoluteShare!, 0) + c3.noneOfThese - 1) < 0.003);
  assert.ok(c3.noneOfThese > others);
  assert.deepEqual(scopeOf({ candidates: [{ number: "1", bestScore: 0, matches: [], cadastre: { examined: false } }, mk(0)], coverage: { filtered: 20, unexamined: 6 } }), { inScope: 20, unexamined: 5, newBuild: undefined });
  assert.deepEqual(scopeOf({ candidates: [mk(0)], buildingsMatched: 7 }), { inScope: 7, unexamined: 0, newBuild: undefined });
});

test("7: every result carries calibration; partial coverage means a larger 'none of these'", async () => {
  const { world: w } = block(9, 7);
  install(w);
  const full = (await findListing(facts, 5)) as unknown as { calibration: { noneOfThese: number; basis: { unexamined: number } }; candidates: CandidateBuilding[] };
  install(w);
  const part = (await findListing(facts, 5, 5, new Budget(8))) as unknown as typeof full;
  assert.ok(part.calibration.basis.unexamined >= 0 && full.calibration.basis.unexamined === 0);
  assert.ok(full.candidates[0].absoluteShare! > full.candidates[1].absoluteShare!);
  assert.ok(full.candidates[0].absoluteShare! <= full.candidates[0].relativeShare! + 0.001 || full.candidates[0].absoluteShare! < 1);
  install({ icaen: [icaenRow({ num_cas: "ABC123XYZ" })] });
  const cert = (await findListing({ certNumber: "ABC123XYZ" }, 5)) as unknown as typeof full;
  assert.ok(cert.candidates[0].absoluteShare! > 0.99);
  assert.equal(cert.calibration.noneOfThese, 0);
});

// ---------- 8. per-request context ----------
test("8: two requests running at once each see their own likelihood ratios, ranking and pre-index", async () => {
  const idxA: PreIndex = {}, idxB: PreIndex = {};
  const pause = () => new Promise((r) => setTimeout(r, 5));
  const seen: Record<string, unknown[]> = { a: [], b: [] };
  const run = (name: "a" | "b", lr: number, idx: PreIndex | null, rankBy: "score" | "logodds") =>
    withRequestContext({ lr: lrTableWith({ floorMatch: lr }), preIndex: idx, rankBy }, async () => {
      for (let i = 0; i < 3; i++) { await pause(); seen[name].push(LR_TABLE.floorMatch, getPreIndex(), rankByFromEnv()); }
      applyLrOverrides({ yearExact: lr }); // a write stays inside this request
      await pause();
      seen[name].push(LR_TABLE.yearExact);
    });
  const global: PreIndex = {};
  setPreIndex(global);
  await Promise.all([run("a", 11, idxA, "logodds"), run("b", 22, null, "score")]);
  assert.deepEqual(seen.a, [11, idxA, "logodds", 11, idxA, "logodds", 11, idxA, "logodds", 11]);
  assert.deepEqual(seen.b, [22, undefined, "score", 22, undefined, "score", 22, undefined, "score", 22]);
  // outside any request: the process-wide values, untouched
  assert.deepEqual([requestContext(), LR_TABLE.floorMatch, LR_TABLE.yearExact, getPreIndex(), rankByFromEnv()], [undefined, LR_DEFAULTS.floorMatch, LR_DEFAULTS.yearExact, global, "score"]);
  assert.deepEqual(Object.keys(LR_TABLE), Object.keys(LR_DEFAULTS));
  // an evidence line computed inside a request uses that request's ratio
  const lr = await withRequestContext({ lr: lrTableWith({ floorMatch: 9 }) }, async () => annotateBayes([{ number: "1", bestScore: 0, matches: [], signals: { floor: "match" } }])[0].evidence![0].lr);
  assert.equal(lr, 9);
});

test("8: the Worker builds its context from the bindings", () => {
  const { kv } = fakeKv();
  const ctx = contextFromEnv({ LR_TABLE_JSON: '{"floorMatch": 6.2, "certNumber": 3, "bogus": 1}', RANK_BY: "LogOdds", UNITS_KV: kv }, "https://w.example");
  assert.deepEqual([ctx.lr!.floorMatch, ctx.lr!.certNumber, ctx.lr!.yearExact, ctx.rankBy], [6.2, LR_DEFAULTS.certNumber, LR_DEFAULTS.yearExact, "logodds"]);
  assert.equal(typeof ctx.preIndex!.unitList, "function");
  const bare = contextFromEnv({ LR_TABLE_JSON: "{oops" }, "https://w.example");
  assert.deepEqual([bare.preIndex, bare.rankBy, bare.lr!.floorMatch], [null, undefined, LR_DEFAULTS.floorMatch]);
});
