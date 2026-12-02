// Ported from apps/web/src/lib/heic.ts - keep in sync with the web copy.
import { createHeicCache, registerHeicPool, type HeicRequest } from '@/lib/heic-cache';
import { createHeicPool, type PoolWorker } from '@/lib/heic-pool';
import { persistGet, persistPut } from '@/lib/heic-persist';
import { currentBudget, subscribeBudget } from '@/lib/resource-budget';

// Decoding is CPU-bound and a single Worker is single-threaded, so one shared
// worker would serialize every decode onto one core no matter how many the
// cache admits at once. A pool of workers spreads decodes across cores instead.
//
// Capped at 2 (was 4): each worker holds a *full-size* decoded RGBA bitmap of
// the source - ~48MB for a 12MP photo, ~190MB for a 48MP one - and
// createImageBitmap transiently doubles that, so N concurrent decodes cost
// N times that peak. Crucially, the renderer only decodes photos the server
// *couldn't* thumbnail (the 415 path), i.e. the large ones, so every decode
// reaching this pool is a big one; small images are served by the server
// thumbnail and never hit here, so this cap doesn't cost their throughput.
const poolSize = Math.max(1, Math.min(2, (navigator.hardwareConcurrency ?? 4) - 1));

// Workers are spawned lazily by the pool itself, so a session that never
// opens a HEIC never spawns one.
const pool = createHeicPool({
  // `PoolWorker` is deliberately narrower than DOM's `Worker` (so tests can inject a
  // fake without ever constructing a real one); a real Worker satisfies it at
  // runtime (postMessage/terminate/onmessage/onerror/onmessageerror all exist with
  // compatible behavior), but its `on*` handler types are more specific
  // (`MessageEvent`/`ErrorEvent`, not `PoolWorker`'s minimal `{ data: unknown }`/
  // `unknown`), so the assignment needs an explicit cast.
  spawn: () =>
    new Worker(new URL('./heic.worker.ts', import.meta.url), { type: 'module' }) as unknown as PoolWorker,
  size: poolSize,
});

// Let clearHeicCaches() (logout) terminate this pool's workers too - see the
// registry comment in heic-cache.ts for why this is a registration call
// rather than that module importing this one back.
registerHeicPool(pool);

// The cache's concurrency cap must match the pool size: if it admitted fewer
// decodes than there are workers, some workers would always sit idle; if it
// admitted more, the extra decodes would just queue inside the pool anyway.
//
// `persistGet`/`persistPut` back the in-memory LRU with the Cache API, so a
// decoded thumbnail survives a page reload - a refresh serves it without
// re-downloading the original or re-running the WASM decode.
const cache = createHeicCache({
  // Under critical memory pressure no new decode starts (each holds a full
  // size bitmap); a persisted copy, read before the decoder, still shows.
  decoder: (url, maxDim) =>
    currentBudget().pressure === 'critical' ? Promise.reject(new Error('memory pressure')) : pool.decode(url, maxDim),
  concurrency: Math.min(pool.size, currentBudget().heicDecodeConcurrency),
  maxEntries: currentBudget().heicMemEntries,
  persistGet,
  persistPut,
});

// The resource budget can lower both while the app runs (a small machine,
// or memory pressure): shrink the LRU and the decode width at once.
subscribeBudget((b) => {
  cache.setLimits({ maxEntries: b.heicMemEntries, concurrency: Math.min(pool.size, b.heicDecodeConcurrency) });
});

/** Resolves to an object URL for a decoded, downscaled preview of a HEIC file. */
export function getHeicPreviewUrl(req: HeicRequest): Promise<string> {
  return cache.get(req);
}

/**
 * Releases a preview URL taken via `getHeicPreviewUrl`. Call exactly once per
 * `getHeicPreviewUrl` (e.g. on unmount) so the cache can revoke the object URL
 * once no component is displaying it.
 */
export function releaseHeicPreviewUrl(req: HeicRequest): void {
  cache.release(req);
}

// `clearHeicCaches()` (logout teardown) lives in heic-cache.ts, which tracks
// every cache it creates and every pool registered via `registerHeicPool` -
// so it clears this singleton's LRU and terminates this singleton's pool
// workers, without an import cycle back to this module.
