/// <reference lib="webworker" />
/**
 * Makes a grid thumbnail from an original the server would not resize
 * (it answered 415: a passthrough format, or a photo too large for the
 * Worker). Fetches /raw here, so the main thread never holds the original,
 * decodes straight to a small bitmap and hands back only a WebP.
 */

import { LOCAL_THUMB_MAX_BYTES, planLocalThumb, readCappedBody } from './local-thumb-rules';
import { imageDimensions, IMAGE_HEADER_BYTES } from './image-dims';

type Msg =
  | { type: 'decode'; id: number; url: string; size: number; maxBytes?: number }
  | { type: 'cancel'; id: number };

const controllers = new Map<number, AbortController>();

async function downscale(url: string, size: number, maxBytes: number, signal: AbortSignal): Promise<{ blob: Blob; small: boolean }> {
  const res = await fetch(url, { credentials: 'include', signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const blob = await readCappedBody(res, maxBytes, signal);
  signal.throwIfAborted();

  // The source size from its header: a slice of the blob, read without
  // decoding. A full createImageBitmap would decode the whole image just to
  // learn its size, which is the cost this worker exists to avoid.
  const head = new Uint8Array(await blob.slice(0, IMAGE_HEADER_BYTES).arrayBuffer());
  const plan = planLocalThumb(imageDimensions(head), size);
  if (!plan) throw new Error('unknown-or-too-large');
  signal.throwIfAborted();

  // Resize during decode, on the long edge only: the full-resolution bitmap
  // is never kept, the aspect ratio is, and a source that already fits is
  // decoded as is rather than upscaled.
  const options: ImageBitmapOptions = { resizeQuality: 'medium' };
  if (plan.resizeWidth) options.resizeWidth = plan.resizeWidth;
  if (plan.resizeHeight) options.resizeHeight = plan.resizeHeight;
  const bitmap = await createImageBitmap(blob, options);
  try {
    signal.throwIfAborted();
    // The header and the decoder can disagree (an EXIF rotation the header
    // read did not see): fit the long edge to `size` whatever came out.
    const scale = Math.min(1, size / Math.max(bitmap.width, bitmap.height));
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('OffscreenCanvas 2D context unavailable');
    ctx.drawImage(bitmap, 0, 0, w, h);
    return { blob: await canvas.convertToBlob({ type: 'image/webp', quality: 0.8 }), small: plan.small };
  } finally {
    bitmap.close();
  }
}

self.onmessage = async (e: MessageEvent<Msg>) => {
  const msg = e.data;
  if (msg.type === 'cancel') {
    controllers.get(msg.id)?.abort();
    return;
  }
  const ac = new AbortController();
  controllers.set(msg.id, ac);
  try {
    const { blob, small } = await downscale(msg.url, msg.size, msg.maxBytes ?? LOCAL_THUMB_MAX_BYTES, ac.signal);
    self.postMessage({ id: msg.id, blob, small });
  } catch (err) {
    self.postMessage({ id: msg.id, error: err instanceof Error ? err.message : String(err) });
  } finally {
    controllers.delete(msg.id);
  }
};
