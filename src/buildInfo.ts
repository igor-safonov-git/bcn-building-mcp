// Which build is running. `npm run build:worker` bakes __BUILD_INFO__ into the bundle (scripts/build-worker.mjs); under
// Node / tsc it is undefined.
declare const __BUILD_INFO__: { version: string; buildId: string; builtAt: string } | undefined;

export const BUILD = typeof __BUILD_INFO__ === "undefined" ? { version: "0.2.0", buildId: "dev", builtAt: undefined } : __BUILD_INFO__;

/** Cloudflare's version-metadata binding (absent unless the deployment declares it). */
export interface VersionMetadata { id?: string; tag?: string; timestamp?: string }

export function healthBody(v?: VersionMetadata) {
  return {
    status: "ok",
    name: "bcn-building-mcp",
    ...BUILD,
    ...(v?.id ? { deployment: { id: v.id, ...(v.tag ? { tag: v.tag } : {}), ...(v.timestamp ? { timestamp: v.timestamp } : {}) } } : {}),
  };
}
