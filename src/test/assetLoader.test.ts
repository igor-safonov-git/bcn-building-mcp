import { test } from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { fetchLayerJson } from "../assetLoader.js";

const mk = (files: Record<string, Buffer | string>) => ({
  async fetch(req: Request) {
    const f = files[new URL(req.url).pathname.slice(1)];
    return f === undefined ? new Response("nf", { status: 404 }) : new Response(typeof f === "string" ? f : new Uint8Array(f));
  },
});

const counting = (a: ReturnType<typeof mk>) => {
  const paths: string[] = [];
  return { paths, fetch: (r: Request) => { paths.push(new URL(r.url).pathname); return a.fetch(r); } };
};

test(".gz preferred, in one request", async () => {
  const a = counting(mk({ "n.json": '{"a":1}', "n.json.gz": gzipSync('{"a":2,"é":[1,2]}') }));
  assert.deepEqual(await fetchLayerJson(a, "http://x", "n.json"), { a: 2, é: [1, 2] });
  assert.deepEqual(a.paths, ["/n.json.gz"]);
});
test("falls back to plain json", async () => {
  const a = counting(mk({ "n.json": '{"a":1}' }));
  assert.deepEqual(await fetchLayerJson(a, "http://x", "n.json"), { a: 1 });
  assert.deepEqual(a.paths, ["/n.json.gz", "/n.json"]);
});
test("missing -> undefined", async () => {
  assert.equal(await fetchLayerJson(mk({}), "http://x", "n.json"), undefined);
});
