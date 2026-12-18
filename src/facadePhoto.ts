// The Cadastre's façade photo of a parcel as bytes, so an MCP tool can hand it to the calling model as an image: the model
// then compares it with the listing's exterior photos in the same turn instead of fetching a URL itself.
import { Budget, BudgetExceededError } from "./http.js";
import { facadePhotoUrl } from "./cadastre.js";
import type { CandidateBuilding } from "./findListing.js";

export const MAX_FACADE_PHOTOS = 3;
/** A façade JPEG is ≈ 30–150 kB; anything much larger is not what we asked for. */
export const MAX_PHOTO_BYTES = 1_500_000;

export interface FacadePhoto { parcelRef: string; address?: string; rank: number; mimeType: string; data: string; bytes: number }

/** Base64 without Buffer (Workers) and without spreading megabytes onto the stack. Pure. */
export function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** JPEG / PNG / WebP / GIF by magic number: the service's content-type is not always set. Pure. */
export function sniffImage(b: Uint8Array): string | undefined {
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return "image/gif";
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45) return "image/webp";
  return undefined;
}

/**
 * Façade photos of the first `n` candidates that have a parcel reference (one request each, charged to the budget). A parcel
 * without a photo, an oversized or non-image answer, or an exhausted budget just leaves that photo out, with a warning.
 */
export async function facadePhotos(cands: CandidateBuilding[], n: number, budget: Budget | undefined, warnings: string[] = []): Promise<FacadePhoto[]> {
  const out: FacadePhoto[] = [];
  const want = cands.map((b, i) => ({ b, rank: i + 1 })).filter((x) => x.b.parcelRef).slice(0, Math.max(0, Math.min(n, MAX_FACADE_PHOTOS)));
  for (const { b, rank } of want) {
    const ref = b.parcelRef!;
    try {
      budget?.take();
      const r = await fetch(facadePhotoUrl(ref), { signal: AbortSignal.timeout(20_000) });
      if (!r.ok) { await r.body?.cancel(); warnings.push(`No façade photo for ${ref} (HTTP ${r.status}).`); continue; }
      const bytes = new Uint8Array(await r.arrayBuffer());
      const mimeType = sniffImage(bytes);
      if (!mimeType || bytes.length > MAX_PHOTO_BYTES) { warnings.push(`No usable façade photo for ${ref} (${mimeType ?? "not an image"}, ${bytes.length} bytes).`); continue; }
      out.push({ parcelRef: ref, ...(b.address ? { address: b.address } : {}), rank, mimeType, data: toBase64(bytes), bytes: bytes.length });
    } catch (e) {
      if (e instanceof BudgetExceededError) { warnings.push(`Subrequest budget reached: façade photos stopped after ${out.length}.`); break; }
      warnings.push(`Façade photo for ${ref} failed: ${(e as Error).message}`);
    }
  }
  return out;
}

/** MCP content blocks: a caption, then the image, per photo — in candidate order. Pure. */
export function photoContent(photos: FacadePhoto[]) {
  return photos.flatMap((p) => [
    { type: "text" as const, text: `Cadastre façade photo of candidate #${p.rank}: ${p.address ?? p.parcelRef} (${p.parcelRef}). Compare with the listing's exterior, balcony, window-view or entrance photos.` },
    { type: "image" as const, data: p.data, mimeType: p.mimeType },
  ]);
}
