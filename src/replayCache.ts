// On-disk record / replay of outbound responses, keyed by URL (Node only; hooked into http.ts). Used by the benchmark so that
// runs are repeatable and, after the first pass, offline:
//   HTTP_CACHE_DIR=http-cache            record what is missing, replay what is there
//   HTTP_CACHE_OFFLINE=1 (with the dir)  replay only: an unrecorded URL fails at once
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { ReplayMissError, setResponseStore, type ResponseStore } from "./http.js";

export interface ReplayStats { replayed: number; recorded: number; missed: number }

/** The URL without the parts that do not change the answer (the optional Socrata app token). Pure. */
export const replayKey = (url: string) => url.replace(/([?&])(\$|%24){2}app_token=[^&]*&?/g, "$1").replace(/[?&]$/, "");

export function fileStore(dir: string, opts: { offline?: boolean } = {}): ResponseStore & { stats: ReplayStats } {
  mkdirSync(dir, { recursive: true });
  const stats: ReplayStats = { replayed: 0, recorded: 0, missed: 0 };
  const file = (url: string) => join(dir, `${createHash("sha256").update(replayKey(url)).digest("hex").slice(0, 32)}.json.gz`);
  return {
    stats,
    get(url) {
      const f = file(url);
      if (existsSync(f)) {
        const { body, status } = JSON.parse(gunzipSync(readFileSync(f)).toString("utf8")) as { body?: string; status?: number };
        stats.replayed++;
        return body !== undefined ? { body } : { status: status! };
      }
      if (opts.offline) { stats.missed++; throw new ReplayMissError(replayKey(url)); }
      return undefined;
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
export function initReplayCache(env: Record<string, string | undefined>) {
  if (!env.HTTP_CACHE_DIR) return;
  active = fileStore(env.HTTP_CACHE_DIR, { offline: /^(1|true|yes)$/i.test(env.HTTP_CACHE_OFFLINE ?? "") });
  setResponseStore(active);
}
