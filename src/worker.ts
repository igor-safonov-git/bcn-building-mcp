// Cloudflare Worker entry: same routes and behaviour as src/server.ts (Express),
// using the SDK's Web Standard Streamable HTTP transport (the core that the Node transport wraps).
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { buildServer, findAssetNeed, type AssetNeed } from "./mcp.js";
import { healthBody, VersionMetadata } from "./buildInfo.js";
import { fetchLayerJson } from "./assetLoader.js";
import { setLayerData, layersLoaded } from "./layers.js";
import { setTransitData, transitLoaded } from "./poi.js";
import { setBarriData, barrisLoaded } from "./barris.js";
import { setParcelsSummaryData, parcelsSummaryLoaded } from "./parcelsSummary.js";
import { indexFromEnv, D1Like, R2Like, KvLike } from "./preindex.js";
import { lrTableWith } from "./bayes.js";
import { withRequestContext, RequestContext } from "./context.js";
import { findListing, ListingFacts } from "./findListing.js";
import { Budget, SUBREQUEST_CAP } from "./http.js";
import type { PassRunner, PassResult } from "./identify.js";

interface Env {
  /** Optional: Cloudflare version metadata, echoed by /health. */
  CF_VERSION_METADATA?: VersionMetadata;
  MCP_PATH_SECRET?: string;
  /** Optional: JSON object of fitted likelihood ratios (output of `npm run fit:lr`), replacing the defaults in bayes.ts. */
  LR_TABLE_JSON?: string;
  /** Optional: "logodds" orders candidates by the evidence log-odds instead of the points score. */
  RANK_BY?: string;
  SOCRATA_APP_TOKEN?: string;
  /** Optional: street-level façade imagery from Mapillary API v4. */
  MAPILLARY_ACCESS_TOKEN?: string;
  /** Optional: Street View metadata lookup (the key is never returned to clients). */
  GOOGLE_MAPS_API_KEY?: string;
  /** Optional Workers Static Assets binding holding noise.json / heritage.json from `npm run prepare-data`. */
  ASSETS?: { fetch(req: Request): Promise<Response> };
  /** Optional D1 database with the pre-indexed ICAEN certificates / Cadastre buildings (see README "Pre-indexing"). */
  ICAEN_DB?: D1Like;
  /** Optional R2 bucket with the sharded JSON index (icaen/<postcode>.json.gz, bu/<tile>.json.gz). */
  INDEX_BUCKET?: R2Like;
  /** "1" to read index shards from the static assets (index/…) as well. */
  INDEX_ASSETS?: string;
  /** Optional KV namespace: unit lists read from the live Cadastre are stored and reused (write-through). */
  UNITS_KV?: KvLike;
  /** Optional service binding to this same Worker: identify_listing then runs every pass as its own invocation (own subrequests). */
  SELF?: { fetch(req: Request): Promise<Response> };
  /** Subrequests one invocation may make (default 50, the free-plan limit). Set it when your plan allows more: identify_listing then sweeps in-process. */
  SUBREQUEST_LIMIT?: string;
}

/** Cloudflare's per-invocation subrequest limit on the free plan. */
export const DEFAULT_PLATFORM_LIMIT = 50;

/** The settings of one request, taken from the bindings (never from module globals: an isolate serves requests concurrently). Pure. */
export function contextFromEnv(env: Pick<Env, "LR_TABLE_JSON" | "RANK_BY" | "ICAEN_DB" | "INDEX_BUCKET" | "ASSETS" | "INDEX_ASSETS" | "UNITS_KV">, origin: string): RequestContext {
  let fitted: Record<string, number> | undefined;
  if (env.LR_TABLE_JSON) { try { fitted = JSON.parse(env.LR_TABLE_JSON); } catch { /* malformed: keep the defaults */ } }
  return {
    preIndex: indexFromEnv(env, origin) ?? null,
    lr: lrTableWith(fitted),
    ...(env.RANK_BY ? { rankBy: /^log-?odds$/i.test(env.RANK_BY) ? "logodds" as const : "score" as const } : {}),
  };
}

/** identify_listing passes through the self-binding: POST the facts to this Worker's internal route, one invocation per pass. */
export function remotePassRunner(self: { fetch(req: Request): Promise<Response> }, path: string): PassRunner {
  return async (facts, top) => {
    const r = await self.fetch(new Request(`https://self.internal${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ facts, top }) }));
    if (!r.ok) throw new Error(`HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
    return (await r.json()) as PassResult;
  };
}

let layersTried = false;
/**
 * Load the needed prepared files from the ASSETS binding, once per isolate (no-op if not bound / not deployed). Lazy because
 * parsing them costs CPU: heritage.json and noise.json alone are ~200 ms. Returns how many asset requests this call made:
 * they count against Cloudflare's 50-subrequest limit like any other fetch. A request arriving while another one is still
 * loading loads for itself (no promise is shared between requests).
 */
async function loadAssets(env: Env, origin: string, need: AssetNeed): Promise<number> {
  if (!env.ASSETS) return 0;
  let requests = 0;
  const assets = { fetch: (r: Request) => { requests++; return env.ASSETS!.fetch(r); } };
  const get = (name: string) => fetchLayerJson(assets, origin, name);
  // Compact metro/rail exits for "2 min from Verdaguer" (transit.json.gz).
  if (need.transit && !transitLoaded()) { const d = await get("transit.json"); if (d) setTransitData(d); }
  if (need.barris && !barrisLoaded()) { const d = await get("barris.json"); if (d) setBarriData(d); }
  // Static building index: a pin search inside the city reads it instead of the live Cadastre map.
  if (need.parcels && !parcelsSummaryLoaded()) { const d = await get("parcels-summary.json"); if (d) setParcelsSummaryData(d); }
  if (need.layers && !layersTried) {
    const have = layersLoaded();
    setLayerData({ noise: have.noise ? undefined : await get("noise.json"), heritage: have.heritage ? undefined : await get("heritage.json") });
    layersTried = true;
  }
  return requests;
}

const MAX_BODY = 1024 * 1024; // express.json({ limit: "1mb" })

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // Make Worker bindings visible the same way Node sees process.env (used by icaen.ts).
    if (env.SOCRATA_APP_TOKEN) process.env.SOCRATA_APP_TOKEN = env.SOCRATA_APP_TOKEN;
    if (env.MAPILLARY_ACCESS_TOKEN) process.env.MAPILLARY_ACCESS_TOKEN = env.MAPILLARY_ACCESS_TOKEN;
    if (env.GOOGLE_MAPS_API_KEY) process.env.GOOGLE_MAPS_API_KEY = env.GOOGLE_MAPS_API_KEY;

    const url = new URL(request.url);
    const secret = env.MCP_PATH_SECRET;
    const path = secret ? `/mcp/${secret}` : "/mcp";

    if (url.pathname === "/health" && request.method === "GET") return json(200, healthBody(env.CF_VERSION_METADATA));
    // One search pass as its own invocation (identify_listing calls it through the SELF binding). Same secret as /mcp.
    const internal = secret ? `/internal/find/${secret}` : "/internal/find";
    if (url.pathname === internal && request.method === "POST") {
      let body: { facts?: ListingFacts; top?: number };
      try { body = JSON.parse(await request.text()); } catch { return new Response("invalid json", { status: 400 }); }
      if (!body?.facts || typeof body.facts !== "object") return new Response("facts required", { status: 400 });
      const spent = await loadAssets(env, url.origin, findAssetNeed(body.facts));
      return withRequestContext(contextFromEnv(env, url.origin), async () => {
        try {
          const top = Math.max(1, Math.min(30, Number(body.top) || 10));
          return json(200, await findListing(body.facts!, top, 5, new Budget(SUBREQUEST_CAP, spent)));
        } catch (e) {
          return json(500, { error: (e as Error).message });
        }
      });
    }
    if (url.pathname !== path) return new Response("Cannot " + request.method + " " + url.pathname, { status: 404 });

    if (request.method === "GET" || request.method === "DELETE")
      return json(405, { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null });
    if (request.method !== "POST") return new Response(null, { status: 404 });

    // Mirror express.json(): only parse JSON bodies; invalid JSON -> 400; too large -> 413.
    let parsedBody: unknown = undefined;
    const ct = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    const raw = await request.text();
    if (ct === "application/json" || ct.endsWith("+json")) {
      if (new TextEncoder().encode(raw).length > MAX_BODY)
        return new Response("request entity too large", { status: 413 });
      if (raw.length) {
        try {
          parsedBody = JSON.parse(raw);
        } catch {
          return new Response("invalid json", { status: 400 });
        }
      }
    }

    // Pre-index, fitted likelihood ratios and ranking are per request (context.ts), read from the bindings.
    return withRequestContext(contextFromEnv(env, url.origin), async () => {
      const server = buildServer({
        ensureAssets: (need) => loadAssets(env, url.origin, need),
        remotePass: env.SELF ? remotePassRunner(env.SELF, internal) : undefined,
        platformSubrequestLimit: Number(env.SUBREQUEST_LIMIT) > 0 ? Number(env.SUBREQUEST_LIMIT) : DEFAULT_PLATFORM_LIMIT,
      });
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      try {
        await server.connect(transport);
        const fwd = new Request(request.url, { method: "POST", headers: request.headers });
        return await transport.handleRequest(fwd, { parsedBody });
      } catch (e) {
        return json(500, { jsonrpc: "2.0", error: { code: -32603, message: (e as Error).message }, id: null });
      }
    });
  },
};
