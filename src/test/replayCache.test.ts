import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Budget, getText, ReplayMissError, setResponseStore } from "../http.js";
import { cacheMode, fileStore, initReplayCache, mixedHosts, replayKey, replayStats, type ReplayStats } from "../replayCache.js";

const realFetch = globalThis.fetch;
const none: ReplayStats = { cacheHits: 0, liveFetches: 0, liveCadastreFetches: 0, liveOtherFetches: 0, recorded: 0, cacheMissErrors: 0 };
const CAT = "https://ovc.catastro.meh.es/INSPIRE/wfsBU.aspx?q=1";
const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "replay-")); dirs.push(d); return d; };
afterEach(() => {
  globalThis.fetch = realFetch;
  setResponseStore(undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const fake = (status: number, body = "") => {
  const calls: string[] = [];
  globalThis.fetch = (async (u: string | URL) => { calls.push(String(u)); return new Response(body, { status }); }) as typeof fetch;
  return calls;
};

test("a response is recorded once, then replayed without the network and still charged to the budget", async () => {
  const dir = tmp();
  setResponseStore(fileStore(dir));
  const calls = fake(200, "hello");
  assert.equal(await getText("https://example.test/a?x=1"), "hello");
  const store = fileStore(dir, { mode: "offline" });
  setResponseStore(store);
  const budget = new Budget(5);
  assert.equal(await getText("https://example.test/a?x=1", 1000, budget), "hello");
  assert.equal(calls.length, 1);
  assert.equal(budget.used, 1);
  assert.deepEqual(store.stats, { ...none, cacheHits: 1 });
});

test("offline: an unrecorded URL fails at once, without retries or a request", async () => {
  const store = fileStore(tmp(), { mode: "offline" });
  setResponseStore(store);
  const calls = fake(200, "no");
  await assert.rejects(getText("https://example.test/b"), ReplayMissError);
  assert.equal(calls.length, 0);
  assert.deepEqual(store.stats, { ...none, cacheMissErrors: 1 });
});

test("a 404 is an answer and is replayed; a 520 is not recorded", async () => {
  const dir = tmp();
  setResponseStore(fileStore(dir));
  fake(404);
  await assert.rejects(getText("https://example.test/gone"), /HTTP 404/);
  fake(520);
  await assert.rejects(getText("https://example.test/flaky", 1000, undefined, { maxRetries: 0 }), /HTTP 520/);
  const calls = fake(200, "back");
  await assert.rejects(getText("https://example.test/gone"), /HTTP 404/);
  assert.equal(await getText("https://example.test/flaky"), "back");
  assert.deepEqual(calls, ["https://example.test/flaky"]);
});

test("a WFS exception report sent with HTTP 200 is not recorded", async () => {
  setResponseStore(fileStore(tmp()));
  const calls = fake(200, "<ExceptionReport><x/></ExceptionReport>");
  await getText("https://example.test/wfs");
  await getText("https://example.test/wfs");
  assert.equal(calls.length, 2);
});

test("the Socrata app token is not part of the key", () => {
  assert.equal(replayKey("https://x.test/r.json?%24%24app_token=abc&a=1"), "https://x.test/r.json?a=1");
  assert.equal(replayKey("https://x.test/r.json?a=1&%24%24app_token=abc"), "https://x.test/r.json?a=1");
});

test("mixed: a Cadastre miss is fetched once, persisted, then replayed", async () => {
  const dir = tmp();
  const store = fileStore(dir, { mode: "mixed" });
  setResponseStore(store);
  const calls = fake(200, "parcel");
  assert.equal(await getText(CAT), "parcel");
  assert.equal(await getText(CAT), "parcel");
  assert.equal(calls.length, 1);
  assert.deepEqual(store.stats, { ...none, cacheHits: 1, liveFetches: 1, liveCadastreFetches: 1, recorded: 1 });
  setResponseStore(fileStore(dir, { mode: "offline" })); // a later run finds it on disk
  assert.equal(await getText(CAT), "parcel");
  assert.equal(calls.length, 1);
});

test("mixed: another host is refused without a request, but a recorded answer of it is replayed", async () => {
  const dir = tmp();
  const calls = fake(200, "rows");
  setResponseStore(fileStore(dir));
  await getText("https://other.test/recorded");
  const store = fileStore(dir, { mode: "mixed" });
  setResponseStore(store);
  assert.equal(await getText("https://other.test/recorded"), "rows");
  await assert.rejects(getText("https://other.test/missing"), ReplayMissError);
  await assert.rejects(getText("https://ovc.catastro.meh.es.evil.test/x"), ReplayMissError);
  assert.equal(calls.length, 1);
  assert.deepEqual(store.stats, { ...none, cacheHits: 1, cacheMissErrors: 2 });
});

test("mixed: transient failures are retried and counted, never recorded", async () => {
  const store = fileStore(tmp(), { mode: "mixed", gapMs: 0 });
  setResponseStore(store);
  fake(503);
  await assert.rejects(getText(CAT, 1000, undefined, { maxRetries: 1, backoffMs: 0 }), /HTTP 503/);
  fake(200, "<ExceptionReport/>");
  await getText(CAT);
  assert.deepEqual(store.stats, { ...none, liveFetches: 3, liveCadastreFetches: 3 });
});

test("mixed: live Cadastre requests are spaced apart", async () => {
  setResponseStore(fileStore(tmp(), { mode: "mixed", gapMs: 60 }));
  fake(200, "ok");
  const at = Date.now();
  await Promise.all([1, 2, 3].map((n) => getText(`${CAT}&n=${n}`)));
  assert.ok(Date.now() - at >= 110);
});

test("HTTP_CACHE_MIXED_HOSTS widens what mixed mode may fetch", async () => {
  const other = "https://other.test/x";
  assert.equal(mixedHosts(undefined)(other), false);
  assert.equal(mixedHosts("all")(other), true);
  assert.equal(mixedHosts("other.test")(other), true);
  assert.equal(mixedHosts("other.test")(CAT), false);
  assert.equal(mixedHosts("cadastre, other.test")(CAT), true);
  assert.throws(() => mixedHosts("cadaster"), /HTTP_CACHE_MIXED_HOSTS/);
  const calls = fake(200, "x");
  initReplayCache({ HTTP_CACHE_DIR: tmp(), HTTP_CACHE_MODE: "mixed", HTTP_CACHE_MIXED_HOSTS: "all" });
  await getText(other);
  assert.equal(calls.length, 1);
  assert.deepEqual(replayStats(), { ...none, liveFetches: 1, liveOtherFetches: 1, recorded: 1 });
});

test("cache mode from the environment", () => {
  const HTTP_CACHE_DIR = "d";
  assert.equal(cacheMode({}), "record");
  assert.equal(cacheMode({ HTTP_CACHE_DIR }), "record");
  assert.equal(cacheMode({ HTTP_CACHE_OFFLINE: "1" }), "offline");
  assert.equal(cacheMode({ HTTP_CACHE_DIR, HTTP_CACHE_OFFLINE: "0" }), "record");
  assert.equal(cacheMode({ HTTP_CACHE_DIR, HTTP_CACHE_MODE: "mixed" }), "mixed");
  assert.equal(cacheMode({ HTTP_CACHE_DIR, HTTP_CACHE_OFFLINE: "mixed" }), "mixed");
  assert.equal(cacheMode({ HTTP_CACHE_DIR, HTTP_CACHE_MODE: "offline", HTTP_CACHE_OFFLINE: "1" }), "offline");
  assert.throws(() => cacheMode({ HTTP_CACHE_DIR, HTTP_CACHE_MODE: "mix" }), /"record", "offline" or "mixed"/);
  assert.throws(() => cacheMode({ HTTP_CACHE_DIR, HTTP_CACHE_MODE: "mixed", HTTP_CACHE_OFFLINE: "1" }), /contradicts/);
  assert.throws(() => cacheMode({ HTTP_CACHE_MODE: "mixed" }), /needs HTTP_CACHE_DIR/);
  assert.throws(() => cacheMode({ HTTP_CACHE_OFFLINE: "mixed" }), /needs HTTP_CACHE_DIR/);
});
