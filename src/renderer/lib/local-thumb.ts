/**
 * The app's one local-thumbnail pipeline: worker pool, cache and uploader,
 * sized by the resource budget. A tile whose server thumbnail answered 415
 * asks here (see FilePreviewImage).
 *
 * The budget has no keys of its own for this decoder: it reuses
 * `heicDecodeConcurrency` and `heicMemEntries`, the same ceilings the HEIC
 * path uses, since both decoders do the same kind of work. The pool is at
 * most two workers, and the cache admits only `heicDecodeConcurrency` jobs,
 * so the workers actually running follow the budget (an idle one exits).
 * The largest original fetched follows the budget too (localThumbMaxBytes),
 * and under critical pressure no new decode starts.
 *
 * Persisted thumbnails have their own Cache API store (heic-persist's raster
 * store, with its own cap), which logout deletes with the HEIC one.
 */
import { apiBase } from "@/lib/api-client";
import { registerHeicPool } from "@/lib/heic-cache";
import type { PoolWorker } from "@/lib/heic-pool";
import { rasterPersistGet, rasterPersistPut } from "@/lib/heic-persist";
import { createLocalThumbCache, type LocalThumbRequest } from "@/lib/local-thumb-cache";
import { createLocalThumbPool, isUndersizedLocalThumb } from "@/lib/local-thumb-pool";
import { localThumbMaxBytes } from "@/lib/local-thumb-rules";
import { currentBudget, subscribeBudget } from "@/lib/resource-budget";
import { createThumbUploader, type ThumbUploadJob } from "@/lib/thumb-upload";

export interface LocalThumbPreviewRequest extends LocalThumbRequest {
  /**
   * Send the result to the server for other devices. Only for a normal
   * workspace file the user can write to, at the version the grid knows as
   * current; never for a locked file, a file seen through a share, or a GIF.
   */
  upload?: boolean;
}

const poolSize = Math.max(1, Math.min(2, (navigator.hardwareConcurrency ?? 4) - 1));

const pool = createLocalThumbPool({
  spawn: () =>
    new Worker(new URL("./local-thumb.worker.ts", import.meta.url), { type: "module" }) as unknown as PoolWorker,
  size: poolSize,
});

export function thumbUploadUrl(job: Pick<ThumbUploadJob, "fileId" | "version" | "size">): string {
  const params = new URLSearchParams({ w: String(job.size), v: String(job.version) });
  return `${apiBase()}/api/files/${job.fileId}/thumb?${params}`;
}

/**
 * After a 413, one more try at a lower quality. The input is our own small
 * WebP (at most 512 px), so decoding it here costs next to nothing.
 */
async function reencodeSmaller(blob: Blob, size: number): Promise<Blob> {
  const bitmap = await createImageBitmap(blob);
  try {
    const scale = Math.min(1, size / Math.max(bitmap.width, bitmap.height));
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("OffscreenCanvas 2D context unavailable");
    ctx.drawImage(bitmap, 0, 0, w, h);
    return await canvas.convertToBlob({ type: "image/webp", quality: 0.6 });
  } finally {
    bitmap.close();
  }
}

const uploader = createThumbUploader({
  url: thumbUploadUrl,
  reencode: reencodeSmaller,
  pressure: () => currentBudget().pressure,
  subscribe: (onChange) => subscribeBudget(() => onChange()),
});

const cache = createLocalThumbCache({
  decoder: (url, size, signal) => {
    const budget = currentBudget();
    // Under critical pressure no new decode starts; a persisted copy (read
    // before the decoder is asked) still shows.
    if (budget.pressure === "critical") return Promise.reject(new Error("memory pressure"));
    return pool.decode(url, size, signal, localThumbMaxBytes(budget));
  },
  concurrency: Math.min(pool.size, currentBudget().heicDecodeConcurrency),
  maxEntries: currentBudget().heicMemEntries,
  persistGet: rasterPersistGet,
  persistPut: rasterPersistPut,
  onFresh: (req, blob) => {
    const r = req as LocalThumbPreviewRequest;
    if (!r.upload || r.query) return;
    // Made from a source smaller than the tile: other devices would get it
    // as a tile-size thumbnail, i.e. upscaled. Keep it on this device only.
    if (isUndersizedLocalThumb(blob)) return;
    uploader.enqueue({ fileId: r.fileId, version: r.version ?? 0, size: r.size, blob });
  },
});

subscribeBudget((b) => {
  cache.setLimits({ maxEntries: b.heicMemEntries, concurrency: Math.min(pool.size, b.heicDecodeConcurrency) });
});

// Logout: drop every URL, stop the workers, forget queued uploads.
registerHeicPool({
  destroy: () => {
    cache.clear();
    pool.destroy();
    uploader.reset();
  },
});

/** Object URL of a locally made thumbnail. Pair every call with `releaseLocalThumbUrl`. */
export function getLocalThumbUrl(req: LocalThumbPreviewRequest): Promise<string> {
  return cache.get(req);
}

export function releaseLocalThumbUrl(req: LocalThumbPreviewRequest): void {
  cache.release(req);
}
