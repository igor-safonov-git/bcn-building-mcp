// Cloudflare Worker entry: same routes and behaviour as src/server.ts (Express),
// using the SDK's Web Standard Streamable HTTP transport (the core that the Node transport wraps).
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { buildServer } from "./mcp.js";
import { healthBody, VersionMetadata } from "./buildInfo.js";
import { fetchLayerJson } from "./assetLoader.js";
import { setLayerData, layersLoaded } from "./layers.js";
import { setTransitData, transitLoaded } from "./poi.js";
import { indexFromEnv, setPreIndex, D1Like, R2Like } from "./preindex.js";
import { applyLrOverrides } from "./bayes.js";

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
}

let assetsTried = false;
/**
 * Load prepared layer files from the ASSETS binding once per isolate (no-op if not bound / not deployed). Returns how many
 * asset requests this invocation made: they count against Cloudflare's 50-subrequest limit like any other fetch.
 */
async function loadLayerAssets(env: Env, origin: string): Promise<number> {
  if (!env.ASSETS) return 0;
  let requests = 0;
  const assets = { fetch: (r: Request) => { requests++; return env.ASSETS!.fetch(r); } };
  const get = (name: string) => fetchLayerJson(assets, origin, name);
  // Compact metro/rail exits for "2 min from Verdaguer" (transit.json.gz). Before the once-only gate: a request arriving while
  // another one is still loading must not run without them (each loads for itself; no promise is shared between requests).
  if (!transitLoaded()) setTransitData(await get("transit.json"));
  if (assetsTried) return requests;
  assetsTried = true;
  const have = layersLoaded();
  setLayerData({ noise: have.noise ? undefined : await get("noise.json"), heritage: have.heritage ? undefined : await get("heritage.json") });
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

    const assetRequests = await loadLayerAssets(env, url.origin);
    // Pre-indexed data: used when D1 / R2 (or index/ assets) are bound; otherwise undefined => live Socrata / WFS as before.
    setPreIndex(indexFromEnv(env, url.origin));
    // Optional fitted likelihood ratios / evidence ranking (see README "Benchmark and fitting").
    if (env.LR_TABLE_JSON) { try { applyLrOverrides(JSON.parse(env.LR_TABLE_JSON)); } catch { /* malformed: keep the defaults */ } }
    if (env.RANK_BY) process.env.RANK_BY = env.RANK_BY;
    const server = buildServer({ preSpentSubrequests: assetRequests });
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    try {
      await server.connect(transport);
      const fwd = new Request(request.url, { method: "POST", headers: request.headers });
      return await transport.handleRequest(fwd, { parsedBody });
    } catch (e) {
      return json(500, { jsonrpc: "2.0", error: { code: -32603, message: (e as Error).message }, id: null });
    }
  },
};
