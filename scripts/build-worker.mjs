// Bundles the Worker (same esbuild settings as before) and bakes in the build identifier reported by GET /health.
// buildId = first 12 hex of SHA-256 over the non-test sources and the lockfile: same sources => same id.
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";

const hash = createHash("sha256");
const sources = readdirSync("src", { recursive: true }).map(String).filter((f) => f.endsWith(".ts") && !f.startsWith("test")).sort();
for (const f of [...sources.map((f) => `src/${f}`), "package-lock.json"]) hash.update(f).update(readFileSync(f));
const info = { version: JSON.parse(readFileSync("package.json", "utf8")).version, buildId: hash.digest("hex").slice(0, 12), builtAt: new Date().toISOString() };

const common = {
  entryPoints: ["src/worker.ts"], bundle: true, format: "esm", platform: "node", target: "es2022",
  conditions: ["workerd", "worker", "browser"], define: { __BUILD_INFO__: JSON.stringify(info) }, logLevel: "info",
};
const main = await build({ ...common, outfile: "worker-build/index.js", metafile: true });
writeFileSync("worker-build/meta.json", JSON.stringify(main.metafile));
await build({ ...common, minify: true, outfile: "worker-build/index.min.js" });
console.log(`build ${info.version} ${info.buildId} (${info.builtAt})`);
