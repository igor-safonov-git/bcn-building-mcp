// Loads a JSON layer file from a Workers Static Assets binding. Tries "<name>.gz" first (gzip, decompressed in a stream so only
// the parsed result and one text copy are alive at once), then "<name>": Workers deploy only the .gz files, so that order costs
// one subrequest per asset instead of two.
export type AssetFetcher = { fetch(req: Request): Promise<Response> };

export async function fetchLayerJson(assets: AssetFetcher, origin: string, name: string): Promise<unknown | undefined> {
  try {
    const gz = await assets.fetch(new Request(`${origin}/${name}.gz`));
    // Response.json() = text decode + JSON.parse, without keeping an extra intermediate buffer of the compressed/raw bytes.
    if (gz.ok && gz.body) return await new Response(gz.body.pipeThrough(new DecompressionStream("gzip"))).json();
    await gz.body?.cancel();
    const r = await assets.fetch(new Request(`${origin}/${name}`));
    if (r.ok) return await r.json();
    await r.body?.cancel();
    return undefined;
  } catch {
    return undefined;
  }
}
