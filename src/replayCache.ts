// On-disk record / replay of outbound responses, keyed by URL (Node only; hooked into http.ts). Used by the benchmark so that
// runs are repeatable. HTTP_CACHE_DIR=<dir> turns it on; what happens to a URL that is not in the directory depends on the mode:
//   record  (default)                                        fetch it live and record it, whatever the host
//   offline (HTTP_CACHE_OFFLINE=1 or HTTP_CACHE_MODE=offline) fail at once (ReplayMissError)
//   mixed   (HTTP_CACHE_MODE=mixed or HTTP_CACHE_OFFLINE=mixed)
//           a Cadastre URL is fetched live (at least CADASTRE_GAP_MS apart) and recorded; any other host fails as in offline.
//           HTTP_CACHE_MIXED_HOSTS widens that: "cadastre" (default), "all", or a comma list of host names / "cadastre".
// A recorded answer is served from disk in every mode. Only requests made through getText / getJson (http.ts) are covered:
// façade photos, listing pages and image-provider calls use fetch directly and are neither recorded nor blocked.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { ReplayMissError, setResponseStore, type ResponseStore } from "./http.js";

export type CacheMode = "record" | "offline" | "mixed";
export interface ReplayStats {
  /** Answers served from the directory. */
  cacheHits: number;
  /** Live requests sent (retries and failures included) = liveCadastreFetches + liveOtherFetches. */
  liveFetches: number;
  liveCadastreFetches: number;
  liveOtherFetches: number;
  /** Live answers written to the directory. */
  recorded: number;
  /** Lookups refused with ReplayMissError. */
  cacheMissErrors: number;
}

export const CADASTRE_HOSTS: readonly string[] = ["ovc.catastro.meh.es", "www1.sedecatastro.gob.es", "www.catastro.hacienda.gob.es"];
/** Minimum time between the starts of two live Cadastre requests in mixed mode. */
export const CADASTRE_GAP_MS = 400;
const isCadastre = (url: string) => CADASTRE_HOSTS.includes(new URL(url).hostname);

/** The URL without the parts that do not change the answer (the optional Socrata app token). Pure. */
export const replayKey = (url: string) => url.replace(/([?&])(\$|%24){2}app_token=[^&]*&?/g, "$1").replace(/[?&]$/, "");

/** Which unrecorded URLs mixed mode may fetch, from HTTP_CACHE_MIXED_HOSTS. Pure; throws on an entry that is no host name. */
export function mixedHosts(value: string | undefined): (url: string) => boolean {
  const entries = (value ?? "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
  if (!entries.length) return isCadastre;
  const bad = entries.find((e) => e !== "all" && e !== "cadastre" && !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(e));
  if (bad) throw new Error(`HTTP_CACHE_MIXED_HOSTS: "${bad}" is not "cadastre", "all" or a host name`);
  if (entries.includes("all")) return () => true;
  return (url) => (entries.includes("cadastre") && isCadastre(url)) || entries.includes(new URL(url).hostname);
}

export function fileStore(dir: string, opts: { mode?: CacheMode; allowLive?: (url: string) => boolean; gapMs?: number } = {}): ResponseStore & { stats: ReplayStats } {
  const { mode = "record", allowLive = isCadastre, gapMs = CADASTRE_GAP_MS } = opts;
  mkdirSync(dir, { recursive: true });
  const stats: ReplayStats = { cacheHits: 0, liveFetches: 0, liveCadastreFetches: 0, liveOtherFetches: 0, recorded: 0, cacheMissErrors: 0 };
  let next = 0; // when the next paced request may start
  const file = (url: string) => join(dir, `${createHash("sha256").update(replayKey(url)).digest("hex").slice(0, 32)}.json.gz`);
  return {
    stats,
    get(url) {
      const f = file(url);
      if (existsSync(f)) {
        const { body, status } = JSON.parse(gunzipSync(readFileSync(f)).toString("utf8")) as { body?: string; status?: number };
        stats.cacheHits++;
        return body !== undefined ? { body } : { status: status! };
      }
      if (mode === "offline" || (mode === "mixed" && !allowLive(url))) { stats.cacheMissErrors++; throw new ReplayMissError(replayKey(url)); }
      return undefined;
    },
    async beforeLive(url) {
      const cadastre = isCadastre(url);
      stats.liveFetches++;
      stats[cadastre ? "liveCadastreFetches" : "liveOtherFetches"]++;
      if (mode !== "mixed" || !cadastre) return;
      const slot = Math.max(Date.now(), next);
      next = slot + gapMs;
      if (slot > Date.now()) await new Promise((r) => setTimeout(r, slot - Date.now()));
    },
    put(url, hit) {
      // the Cadastre WFS reports its (often passing) failures with HTTP 200: an answer to ask again, not to keep
      if ("body" in hit && hit.body.includes("<ExceptionReport")) return;
      const f = file(url);
      // write-then-rename: an interrupted run must not leave half a response behind
      writeFileSync(`${f}.tmp`, gzipSync(Buffer.from(JSON.stringify({ url: replayKey(url), ...hit }))));
      renameSync(`${f}.tmp`, f);
      stats.recorded++;
    },
  };
}

let active: ReturnType<typeof fileStore> | undefined;
export const replayStats = () => active?.stats;
/** The mode asked for by HTTP_CACHE_MODE / HTTP_CACHE_OFFLINE. Pure; throws on an unknown or contradictory setting. */
export function cacheMode(env: Record<string, string | undefined>): CacheMode {
  const mode = env.HTTP_CACHE_MODE?.trim().toLowerCase() || undefined;
  if (mode !== undefined && mode !== "record" && mode !== "offline" && mode !== "mixed") throw new Error(`HTTP_CACHE_MODE="${env.HTTP_CACHE_MODE}": use "record", "offline" or "mixed"`);
  const raw = env.HTTP_CACHE_OFFLINE?.trim() ?? "";
  const offline: CacheMode | undefined = /^(1|true|yes)$/i.test(raw) ? "offline" : /^mixed$/i.test(raw) ? "mixed" : undefined;
  if (mode && offline && mode !== offline) throw new Error(`HTTP_CACHE_MODE=${mode} contradicts HTTP_CACHE_OFFLINE=${raw}`);
  const asked = mode ?? offline;
  // HTTP_CACHE_OFFLINE=1 without a directory has always been ignored; the newer settings must not be, or the run goes live unnoticed
  if (!env.HTTP_CACHE_DIR && (mode || offline === "mixed")) throw new Error(`cache mode "${asked}" needs HTTP_CACHE_DIR`);
  return asked ?? "record";
}

export function initReplayCache(env: Record<string, string | undefined>) {
  const mode = cacheMode(env);
  if (!env.HTTP_CACHE_DIR) return;
  active = fileStore(env.HTTP_CACHE_DIR, { mode, ...(mode === "mixed" ? { allowLive: mixedHosts(env.HTTP_CACHE_MIXED_HOSTS) } : {}) });
  setResponseStore(active);
}

/** One line for a run's log. Pure. */
export const formatReplayStats = (s: ReplayStats) =>
  `replay cache: ${s.cacheHits} replayed, ${s.liveFetches} live requests (${s.liveCadastreFetches} Cadastre, ${s.liveOtherFetches} other), ${s.recorded} recorded, ${s.cacheMissErrors} missed (not fetched)`;
