// Loads a JSON layer file from a Workers Static Assets binding. Tries "<name>" first, then "<name>.gz"
// (gzip, decompressed in a stream so only the parsed result and one text copy are alive at once).
export type AssetFetcher = { fetch(req: Request): Promise<Response> };

export async function fetchLayerJson(assets: AssetFetcher, origin: string, name: string): Promise<unknown | undefined> {
  try {
    const r = await assets.fetch(new Request(`${origin}/${name}`));
    if (r.ok) return await r.json();
    await r.body?.cancel();
    const gz = await assets.fetch(new Request(`${origin}/${name}.gz`));
    if (!gz.ok || !gz.body) {
      await gz.body?.cancel();
      return undefined;
    }
    // Response.json() = text decode + JSON.parse, without keeping an extra intermediate buffer of the compressed/raw bytes.
    return await new Response(gz.body.pipeThrough(new DecompressionStream("gzip"))).json();
  } catch {
    return undefined;
  }
}
