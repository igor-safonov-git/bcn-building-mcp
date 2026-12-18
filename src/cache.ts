// Two-level cache for public government services:
//   1. in-memory TTL map (per isolate / process), with in-flight de-duplication;
//   2. Cloudflare Cache API (`caches.default`) when running in a Worker — shared across isolates of the same colo.
// Under Node / the CLI / tests `caches` does not exist, so level 2 silently disappears (no behaviour change).
import type { Budget } from "./http.js";

const store = new Map<string, { at: number; value: unknown }>();
const inflight = new Map<string, Promise<unknown>>();
const TTL_MS = 6 * 60 * 60 * 1000;

interface EdgeCache {
  match(req: Request): Promise<Response | undefined>;
  put(req: Request, res: Response): Promise<void>;
}

/** The Worker's `caches.default`, or undefined under Node / CLI / tests (and if the API throws). */
export function edgeCache(): EdgeCache | undefined {
  try {
    const c = (globalThis as { caches?: { default?: EdgeCache } }).caches?.default;
    return c && typeof c.match === "function" && typeof c.put === "function" ? c : undefined;
  } catch {
    return undefined;
  }
}

/** Cache API keys must be URLs; this host is never contacted. */
const edgeKey = (key: string) => new Request(`https://cache.bcn-building-mcp.invalid/v1/${encodeURIComponent(key).slice(0, 1500)}`);

async function edgeGet<T>(key: string): Promise<{ value: T } | undefined> {
  const c = edgeCache();
  if (!c) return undefined;
  try {
    const r = await c.match(edgeKey(key));
    if (!r) return undefined;
    return { value: (await r.json()) as T };
  } catch {
    return undefined;
  }
}

async function edgePut(key: string, value: unknown, ttlMs: number) {
  const c = edgeCache();
  if (!c) return;
  try {
    const body = JSON.stringify(value);
    if (body === undefined) return;
    await c.put(edgeKey(key), new Response(body, { headers: { "content-type": "application/json", "cache-control": `public, max-age=${Math.floor(ttlMs / 1000)}` } }));
  } catch {
    /* cache is best effort */
  }
}

/** Fetch budget that must be left over before optional Cache API calls may spend any of it. */
export const EDGE_CACHE_HEADROOM = 8;

export interface CachedOpts {
  /**
   * Cache API calls share the Worker's subrequest quota with fetch(), so level 2 is used only when the caller passes its Budget:
   * each match / put is charged to it, and both are skipped when it runs low. The value must be JSON-serialisable.
   */
  budget?: Budget;
  ttlMs?: number;
}

export async function cached<T>(key: string, fn: () => Promise<T>, opts: CachedOpts = {}): Promise<T> {
  const ttl = opts.ttlMs ?? TTL_MS;
  const hit = store.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.value as T;
  const pending = inflight.get(key);
  if (pending) return pending as Promise<T>;
  const afford = () => {
    const b = opts.budget;
    if (!b || !edgeCache() || b.remaining <= EDGE_CACHE_HEADROOM) return false;
    b.take();
    return true;
  };
  const run = (async () => {
    if (afford()) {
      const e = await edgeGet<T>(key);
      if (e) {
        remember(key, e.value);
        return e.value;
      }
    }
    const value = await fn();
    remember(key, value);
    if (afford()) await edgePut(key, value, ttl);
    return value;
  })();
  inflight.set(key, run);
  try {
    return await run;
  } finally {
    inflight.delete(key);
  }
}

function remember(key: string, value: unknown) {
  store.set(key, { at: Date.now(), value });
  if (store.size > 5000) store.delete(store.keys().next().value as string);
}

/** In-memory value for `key`, if still fresh (never costs a subrequest). */
export function peek<T>(key: string): T | undefined {
  const hit = store.get(key);
  return hit && Date.now() - hit.at < TTL_MS ? (hit.value as T) : undefined;
}
export const forget = (key: string) => void store.delete(key);
export const seed = (key: string, value: unknown) => remember(key, value);

/**
 * One Cache API entry holding many results (all map tiles of a circle, all unit lists examined around a pin), so sharing
 * them across isolates costs one subrequest to read and one to write instead of two per item. No-op outside a Worker.
 */
export async function bundleGet<T>(key: string, budget: Budget): Promise<T | undefined> {
  if (!edgeCache() || budget.remaining <= EDGE_CACHE_HEADROOM) return undefined;
  budget.take();
  return (await edgeGet<T>(key))?.value;
}
export async function bundlePut(key: string, value: unknown, budget: Budget): Promise<void> {
  if (!edgeCache() || budget.remaining < 1) return;
  budget.take();
  await edgePut(key, value, TTL_MS);
}

/** Test helper: forget everything held in memory. */
export function clearMemoryCache() {
  store.clear();
  inflight.clear();
}

let last = 0;
/** Ensure at least `gapMs` between calls that go through this gate (slots are reserved synchronously, so concurrent callers queue up). */
export async function throttle(gapMs = 150) {
  const now = Date.now();
  const slot = Math.max(now, last + gapMs);
  last = slot;
  if (slot > now) await new Promise((r) => setTimeout(r, slot - now));
}
