import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Budget, getText, ReplayMissError, setResponseStore } from "../http.js";
import { fileStore, replayKey } from "../replayCache.js";

const realFetch = globalThis.fetch;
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
  const store = fileStore(dir, { offline: true });
  setResponseStore(store);
  const budget = new Budget(5);
  assert.equal(await getText("https://example.test/a?x=1", 1000, budget), "hello");
  assert.equal(calls.length, 1);
  assert.equal(budget.used, 1);
  assert.deepEqual(store.stats, { replayed: 1, recorded: 0, missed: 0 });
});

test("offline: an unrecorded URL fails at once, without retries or a request", async () => {
  const store = fileStore(tmp(), { offline: true });
  setResponseStore(store);
  const calls = fake(200, "no");
  await assert.rejects(getText("https://example.test/b"), ReplayMissError);
  assert.equal(calls.length, 0);
  assert.equal(store.stats.missed, 1);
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
