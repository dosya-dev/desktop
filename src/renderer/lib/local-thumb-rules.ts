// No imports: the decode worker reads this file too, and must not pull in
// the renderer's i18n or palette modules.

/** Originals larger than this are never fetched for a local thumbnail. */
export const LOCAL_THUMB_MAX_BYTES = 200 * 1024 * 1024;
/** The cap on a low-tier machine. */
export const LOCAL_THUMB_MAX_BYTES_LOW = 50 * 1024 * 1024;
/** The cap under elevated or critical memory pressure. */
export const LOCAL_THUMB_MAX_BYTES_PRESSURE = 25 * 1024 * 1024;

/**
 * A source with more pixels than this is never decoded, resized or not: the
 * decoder can hold the full image while it scales. 100 MP covers every
 * phone and most cameras; past it the tile keeps its file-type icon.
 */
export const LOCAL_THUMB_MAX_SOURCE_PIXELS = 100_000_000;

/** The largest original worth fetching for a local thumbnail under the current budget. */
export function localThumbMaxBytes(budget: { tier: string; pressure: string }): number {
  if (budget.pressure === "elevated" || budget.pressure === "critical") return LOCAL_THUMB_MAX_BYTES_PRESSURE;
  return budget.tier === "low" ? LOCAL_THUMB_MAX_BYTES_LOW : LOCAL_THUMB_MAX_BYTES;
}

/** How the worker decodes one source: the resize to ask the decoder for, if any. */
export interface LocalThumbPlan {
  resizeWidth?: number;
  resizeHeight?: number;
  /** The source is smaller than the tile: shown as is, never uploaded as a tile-size thumbnail. */
  small: boolean;
}

/**
 * The decode for a `width` x `height` source and a tile of `size` px.
 *
 * The resize goes on the LONG edge only, so the decoder keeps the aspect
 * ratio and the short edge can only come out smaller: a 100x10000 strip
 * becomes 5x512, never 512x51200. A source that already fits is decoded as
 * is, never upscaled. Null when the source is out of bounds (no size, or
 * more pixels than LOCAL_THUMB_MAX_SOURCE_PIXELS).
 */
export function planLocalThumb(dims: { width: number; height: number } | null, size: number): LocalThumbPlan | null {
  if (!dims) return null;
  const { width: w, height: h } = dims;
  if (!(w > 0 && h > 0) || w * h > LOCAL_THUMB_MAX_SOURCE_PIXELS) return null;
  const long = Math.max(w, h);
  if (long <= size) return { small: long < size };
  return w >= h ? { resizeWidth: size, small: false } : { resizeHeight: size, small: false };
}

/**
 * Rasters Chromium decodes itself (GIF gives its first frame). SVG is left
 * out on purpose: it keeps its file-type icon. HEIC has its own WASM path.
 */
const DECODABLE = new Set(["jpg", "jpeg", "png", "webp", "avif", "gif", "bmp"]);

/**
 * True when a locally made thumbnail may be sent to the server. Never GIF:
 * the server keeps GIFs animated for the web, so a first-frame still is for
 * this device's cache only.
 */
export function mayUploadLocalThumb(fileName: string): boolean {
  const ext = fileName.includes(".") ? fileName.split(".").pop()!.toLowerCase() : "";
  return canMakeLocalThumb(fileName) && ext !== "gif";
}

/** True when a tile whose server thumbnail answered 415 may be made locally. */
export function canMakeLocalThumb(fileName: string, sizeBytes?: number, maxBytes = LOCAL_THUMB_MAX_BYTES): boolean {
  const ext = fileName.includes(".") ? fileName.split(".").pop()!.toLowerCase() : "";
  if (!DECODABLE.has(ext)) return false;
  if (sizeBytes !== undefined && sizeBytes > maxBytes) return false;
  return true;
}

/**
 * A response body as a Blob, refused past `maxBytes`. A declared
 * content-length over the cap is refused before reading. A declared length
 * within the cap is read with `res.blob()`, which lands in the browser's blob
 * store (it can spill to disk) instead of the JS heap; collecting chunks and
 * joining them would hold the file twice. Without a length the body is read
 * chunk by chunk, checking `signal` between chunks, and cancelled the moment
 * it passes the cap.
 */
export async function readCappedBody(res: Response, maxBytes: number, signal?: AbortSignal): Promise<Blob> {
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > maxBytes) {
    void res.body?.cancel().catch(() => {});
    throw new Error("too-large");
  }
  const type = res.headers.get("content-type") ?? "";
  if (!res.body || declared > 0) {
    signal?.throwIfAborted();
    const blob = await res.blob();
    signal?.throwIfAborted();
    // The length can describe an encoded body; the decoded one is what counts.
    if (blob.size > maxBytes) throw new Error("too-large");
    return blob;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw new Error("too-large");
      chunks.push(value);
    }
  } catch (err) {
    void reader.cancel().catch(() => {});
    throw err;
  }
  return new Blob(chunks as BlobPart[], { type });
}
