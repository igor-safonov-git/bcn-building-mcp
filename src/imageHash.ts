// Perceptual photo fingerprints in pure TypeScript (no native modules, runs in workerd):
// dHash (64-bit gradient hash) + a 64-bin colour histogram, from baseline/progressive JPEG (jpeg-js) or 8-bit PNG
// (inflate via DecompressionStream). WebP / AVIF / GIF are not decoded: callers fall back to the URL fingerprint.
import jpeg from "jpeg-js";

export interface Pixels {
  width: number;
  height: number;
  data: Uint8Array; // RGBA
}

export interface PhotoPrint {
  dhash?: string; // 16 hex chars
  histogram?: number[]; // 64 bins, sums to 1
  urlKey?: string;
}

/** Refuse to decode anything larger than this (CPU / memory guard in a Worker). */
export const MAX_DECODE_PIXELS = 4_000_000;

const be32 = (b: Uint8Array, o: number) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;

async function decodePng(b: Uint8Array): Promise<Pixels | undefined> {
  let o = 8;
  let width = 0, height = 0, depth = 0, type = 0, interlace = 0;
  let palette: Uint8Array | undefined;
  const idat: Uint8Array[] = [];
  while (o + 8 <= b.length) {
    const len = be32(b, o);
    const name = String.fromCharCode(b[o + 4], b[o + 5], b[o + 6], b[o + 7]);
    const data = b.subarray(o + 8, o + 8 + len);
    if (name === "IHDR") {
      width = be32(data, 0);
      height = be32(data, 4);
      depth = data[8];
      type = data[9];
      interlace = data[12];
    } else if (name === "PLTE") palette = data;
    else if (name === "IDAT") idat.push(data);
    else if (name === "IEND") break;
    o += 12 + len;
  }
  if (!width || !height || depth !== 8 || interlace || width * height > MAX_DECODE_PIXELS) return undefined;
  const ch = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[type];
  if (!ch || (type === 3 && !palette)) return undefined;
  const stream = new Blob(idat as BlobPart[]).stream().pipeThrough(new DecompressionStream("deflate"));
  const stride = width * ch;
  const expected = (stride + 1) * height;
  const reader = stream.getReader();
  const raw = new Uint8Array(expected);
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (n + value.length > expected) return undefined; // decompression bomb / corrupt
    raw.set(value, n);
    n += value.length;
  }
  if (n !== expected) return undefined;
  const px = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const v = raw[y * (stride + 1) + 1 + x];
      const a = x >= ch ? px[y * stride + x - ch] : 0;
      const up = y ? px[(y - 1) * stride + x] : 0;
      const c = y && x >= ch ? px[(y - 1) * stride + x - ch] : 0;
      let pred = 0;
      if (filter === 1) pred = a;
      else if (filter === 2) pred = up;
      else if (filter === 3) pred = (a + up) >> 1;
      else if (filter === 4) {
        const p = a + up - c, pa = Math.abs(p - a), pb = Math.abs(p - up), pc = Math.abs(p - c);
        pred = pa <= pb && pa <= pc ? a : pb <= pc ? up : c;
      }
      px[y * stride + x] = (v + pred) & 255;
    }
  }
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const s = i * ch;
    let r: number, g: number, bl: number;
    if (type === 2 || type === 6) [r, g, bl] = [px[s], px[s + 1], px[s + 2]];
    else if (type === 3) [r, g, bl] = [palette![px[s] * 3], palette![px[s] * 3 + 1], palette![px[s] * 3 + 2]];
    else r = g = bl = px[s];
    data.set([r, g, bl, 255], i * 4);
  }
  return { width, height, data };
}

export async function decodeImage(b: Uint8Array): Promise<Pixels | undefined> {
  try {
    if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8) {
      const d = jpeg.decode(b, { useTArray: true, formatAsRGBA: true, tolerantDecoding: true, maxResolutionInMP: MAX_DECODE_PIXELS / 1e6, maxMemoryUsageInMB: 64 });
      return { width: d.width, height: d.height, data: d.data };
    }
    if (b.length > 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return await decodePng(b);
  } catch {
    return undefined;
  }
  return undefined;
}

/** Area-averaged greyscale resize. */
function shrink(p: Pixels, w: number, h: number): number[] {
  const out: number[] = [];
  for (let j = 0; j < h; j++)
    for (let i = 0; i < w; i++) {
      const x0 = Math.floor((i * p.width) / w), x1 = Math.max(x0 + 1, Math.floor(((i + 1) * p.width) / w));
      const y0 = Math.floor((j * p.height) / h), y1 = Math.max(y0 + 1, Math.floor(((j + 1) * p.height) / h));
      let sum = 0, n = 0;
      for (let y = y0; y < y1 && y < p.height; y++)
        for (let x = x0; x < x1 && x < p.width; x++) {
          const o = (y * p.width + x) * 4;
          sum += 0.299 * p.data[o] + 0.587 * p.data[o + 1] + 0.114 * p.data[o + 2];
          n++;
        }
      out.push(n ? sum / n : 0);
    }
  return out;
}

export function dHash(p: Pixels): string {
  const g = shrink(p, 9, 8);
  let hex = "";
  for (let row = 0; row < 8; row++) {
    let byte = 0;
    for (let col = 0; col < 8; col++) byte = (byte << 1) | (g[row * 9 + col] < g[row * 9 + col + 1] ? 1 : 0);
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

export function colorHistogram(p: Pixels): number[] {
  const bins = new Array<number>(64).fill(0);
  const step = Math.max(1, Math.floor((p.width * p.height) / 40_000));
  let n = 0;
  for (let i = 0; i < p.width * p.height; i += step) {
    const o = i * 4;
    bins[((p.data[o] >> 6) << 4) | ((p.data[o + 1] >> 6) << 2) | (p.data[o + 2] >> 6)]++;
    n++;
  }
  return bins.map((b) => b / Math.max(1, n));
}

export const isHash = (s: string) => /^[0-9a-f]{16}$/i.test(s);

export function hamming(a: string, b: string): number {
  let d = 0;
  for (let i = 0; i < 16; i += 2) {
    let x = parseInt(a.slice(i, i + 2), 16) ^ parseInt(b.slice(i, i + 2), 16);
    while (x) {
      d += x & 1;
      x >>= 1;
    }
  }
  return d;
}

/** 0..1 histogram intersection. */
export const histogramSimilarity = (a: number[], b: number[]) => a.reduce((s, v, i) => s + Math.min(v, b[i] ?? 0), 0);

/**
 * Fingerprint of an image URL: the file identity without CDN host, size/quality segments or query string.
 * Portals re-host photos, so this mostly matches the same portal or a syndicated feed. Short generic names are ignored. Pure.
 */
export function urlFingerprint(url: string): string | undefined {
  try {
    const last = new URL(url).pathname.split("/").filter(Boolean).pop() ?? "";
    const stem = last
      .toLowerCase()
      .replace(/\.(jpe?g|png|webp|avif|gif)$/, "")
      .replace(/[_-](\d{2,4}x\d{2,4}|xl|xxl|large|medium|small|thumb|orig(inal)?)$/, "");
    return stem.length >= 8 && /\d/.test(stem) ? stem : undefined;
  } catch {
    return undefined;
  }
}

export async function printFromBytes(bytes: Uint8Array): Promise<PhotoPrint | undefined> {
  const p = await decodeImage(bytes);
  return p ? { dhash: dHash(p), histogram: colorHistogram(p) } : undefined;
}

export interface PhotoComparison {
  verdict: "same" | "similar" | "different" | "unknown";
  matches: number; // photo pairs that are the same picture
  method?: "dhash" | "url" | "histogram";
}

/** Compare two photo sets. Only positive evidence is strong: different photos never prove different flats. Pure. */
export function comparePhotos(a: PhotoPrint[], b: PhotoPrint[]): PhotoComparison {
  let same = 0, urlSame = 0, hashPairs = 0, bestHist = 0;
  for (const x of a) {
    if (b.some((y) => x.dhash && y.dhash && hamming(x.dhash, y.dhash) <= 10)) same++;
    else if (b.some((y) => x.urlKey && x.urlKey === y.urlKey)) urlSame++;
    for (const y of b) {
      if (x.dhash && y.dhash) hashPairs++;
      if (x.histogram && y.histogram) bestHist = Math.max(bestHist, histogramSimilarity(x.histogram, y.histogram));
    }
  }
  if (same) return { verdict: "same", matches: same + urlSame, method: "dhash" };
  if (urlSame) return { verdict: "same", matches: urlSame, method: "url" };
  if (bestHist >= 0.92) return { verdict: "similar", matches: 0, method: "histogram" };
  if (hashPairs) return { verdict: "different", matches: 0, method: "dhash" };
  return { verdict: "unknown", matches: 0 };
}
