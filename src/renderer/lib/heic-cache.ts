// Ported from apps/web/src/lib/heic-cache.ts - keep in sync with the web copy.
import { fileRawUrl, type FileRef } from '@/lib/file-url';
import { PERSIST_CACHE_NAMES, bumpPersistEpoch } from '@/lib/heic-persist';

export interface HeicRequest extends FileRef {
  /** Longest edge of the decoded output, in px. Thumbs want ~256, the lightbox ~2048. */
  maxDim: number;
}

/** Fetches `url` and returns a decoded, downscaled raster blob. Injected so this module stays testable. */
export type HeicDecoder = (url: string, maxDim: number) => Promise<Blob>;

export function heicCacheKey({ fileId, version, maxDim }: HeicRequest): string {
  return `${fileId}:${version ?? 0}:${maxDim}`;
}

// Registry of every cache created by `createHeicCache`, so `clearHeicCaches()`
// can wipe the in-memory LRU(s) on logout without importing the singleton
// (which lives in heic.ts and would create an import cycle).
const liveCaches = new Set<{ clear: () => void }>();

// Same pattern, for the decode worker pool: heic.ts owns the pool singleton
// (it's the one that constructs real Workers), and heic-cache.ts must not
// import heic.ts back - so heic.ts registers its pool here instead of this
// module reaching for it directly.
const livePools = new Set<{ destroy: () => void }>();

/**
 * Registers a decode pool so `clearHeicCaches()` tears it down on logout too
 * - an account's decode machinery (and the WASM heap high-water mark its
 * workers are holding) goes with its LRU, not just the LRU itself.
 */
export function registerHeicPool(pool: { destroy: () => void }): void {
  livePools.add(pool);
}


/**
 * Clears every decoded HEIC preview: the in-memory LRU(s) (revoking all their
 * object URLs), any registered decode pool's workers, and the persistent
 * Cache API store. Call on logout so one account's decoded photos - and the
 * decode machinery behind them - never linger for the next.
 */
export async function clearHeicCaches(): Promise<void> {
  // First, so a put already past its own checks cannot outlive the delete.
  bumpPersistEpoch();
  for (const c of liveCaches) c.clear();
  for (const p of livePools) p.destroy();
  try {
    if (typeof caches !== 'undefined') await Promise.all(PERSIST_CACHE_NAMES.map((name) => caches.delete(name)));
  } catch {
    // best-effort - persistence teardown must never throw
  }
}

interface HeicCacheOptions {
  decoder: HeicDecoder;
  maxEntries?: number;
  concurrency?: number;
  createUrl?: (blob: Blob) => string;
  revokeUrl?: (url: string) => void;
  /**
   * Optional persistent store (e.g. Cache API) that survives a page reload.
   * Injected so this module stays free of browser-only globals and testable.
   * `persistGet` must never reject (return null on any failure); `persistPut`
   * is fire-and-forget and must swallow its own errors.
   */
  persistGet?: (key: string) => Promise<Blob | null>;
  persistPut?: (key: string, blob: Blob) => void;
}

/**
 * Caches decoded HEIC previews as object URLs.
 *
 * Decoding a 12MP iPhone photo costs ~0.3-1.5s of WASM, and a folder can hold
 * dozens of them, so this does the three things that keep that survivable:
 * dedupes concurrent requests for the same photo, caps how many decode at once,
 * and bounds memory with an LRU that revokes the URLs it drops.
 */
export function createHeicCache(opts: HeicCacheOptions) {
  // Both are `let`: the resource budget lowers them under memory pressure
  // (see setLimits below).
  let maxEntries = opts.maxEntries ?? 60;
  let concurrency = opts.concurrency ?? 3;
  const createUrl = opts.createUrl ?? ((b: Blob) => URL.createObjectURL(b));
  const revokeUrl = opts.revokeUrl ?? ((u: string) => URL.revokeObjectURL(u));

  // Map preserves insertion order, so the first key is the least-recently-used.
  const entries = new Map<string, string>();
  const inflight = new Map<string, Promise<string>>();

  // Live refcount per key: how many mounted consumers currently hold this key's
  // object URL. `insert()` won't revoke an evicted URL while its key is still
  // referenced - it parks the URL in `deferredRevoke` and `release()` revokes
  // it once the last holder lets go. Without this, a long-mounted preview can
  // have its URL revoked out from under it when the LRU evicts a cold entry.
  const refcounts = new Map<string, number>();
  const deferredRevoke = new Map<string, string>();

  function acquire(key: string): void {
    refcounts.set(key, (refcounts.get(key) ?? 0) + 1);
  }

  function release(req: HeicRequest): void {
    const key = heicCacheKey(req);
    const n = (refcounts.get(key) ?? 0) - 1;
    if (n > 0) {
      refcounts.set(key, n);
      return;
    }
    refcounts.delete(key);
    // Nobody wants this photo any more. If its decode is still queued (a fast
    // scroll past a screenful of HEICs), drop it: otherwise every tile the
    // user flew past would still download its multi-megabyte original and
    // spend a second of WASM on it. A decode already running in a worker
    // cannot be stopped from here and simply lands in the LRU.
    const queued = waiting.findIndex((w) => w.key === key);
    if (queued >= 0) {
      const [job] = waiting.splice(queued, 1);
      inflight.delete(key);
      job.cancel();
    }
    // Last holder gone - flush a revoke we deferred while it was on screen.
    const dead = deferredRevoke.get(key);
    if (dead !== undefined) {
      deferredRevoke.delete(key);
      revokeUrl(dead);
    }
  }

  let active = 0;
  // Queued starters, not queued promises: each entry *starts* the decode (and
  // therefore calls the decoder) the moment a slot frees up. This must happen
  // synchronously with `release()` - an `await`-based gate here would delay
  // the decoder call by a microtask tick, which breaks callers (like the
  // controllable-decoder tests) that inspect "how many decodes started" or
  // resolve pending decodes before yielding back to the event loop.
  const waiting: Array<{ key: string; run: () => void; cancel: () => void }> = [];

  function touch(key: string): string | undefined {
    const url = entries.get(key);
    if (url === undefined) return undefined;
    entries.delete(key);
    entries.set(key, url); // re-insert as most-recently-used
    return url;
  }

  function insert(key: string, url: string): void {
    entries.set(key, url);
    trim();
  }

  function trim(): void {
    while (entries.size > maxEntries) {
      const lru = entries.keys().next().value as string;
      const dead = entries.get(lru)!;
      entries.delete(lru);
      // Don't revoke a URL a mounted consumer is still displaying - defer it
      // until the last holder releases (see release()).
      if ((refcounts.get(lru) ?? 0) > 0) {
        deferredRevoke.set(lru, dead);
      } else {
        revokeUrl(dead);
      }
    }
  }

  async function decode(req: HeicRequest, key: string): Promise<string> {
    try {
      // Persistent hit (Cache API) survives a page reload: skip the ~5MB
      // original download AND the ~1s WASM decode entirely.
      // Except for a file opened with an unlock token (`query`): a full-lock
      // file's preview stays in memory for this session, never on disk.
      const persist = !req.query;
      let blob = persist && opts.persistGet ? await opts.persistGet(key) : null;
      if (!blob) {
        blob = await opts.decoder(fileRawUrl(req), req.maxDim);
        // Fire-and-forget: persisting must not delay the preview.
        if (persist) opts.persistPut?.(key, blob);
      }
      const url = createUrl(blob);
      insert(key, url);
      return url;
    } finally {
      // Both must run even when the decode throws, or the slot leaks and the
      // whole cache wedges after `concurrency` failures.
      active--;
      inflight.delete(key);
      // Start the next queued decode synchronously, in the same tick as this
      // one finishing, so a freed slot is claimed immediately rather than a
      // tick later.
      pump();
    }
  }

  function pump(): void {
    while (active < concurrency && waiting.length > 0) waiting.shift()!.run();
  }

  function start(req: HeicRequest, key: string): Promise<string> {
    if (active < concurrency) {
      active++;
      return decode(req, key);
    }
    return new Promise<string>((resolve, reject) => {
      waiting.push({
        key,
        run: () => {
          active++;
          decode(req, key).then(resolve, reject);
        },
        cancel: () => {
          const err = new Error('HEIC decode cancelled');
          err.name = 'AbortError';
          reject(err);
        },
      });
    });
  }

  function get(req: HeicRequest): Promise<string> {
    const key = heicCacheKey(req);
    // Take a reference for this consumer; balanced by a later release(req).
    acquire(key);

    const cached = touch(key);
    if (cached !== undefined) return Promise.resolve(cached);

    const pending = inflight.get(key);
    if (pending) return pending;

    const promise = start(req, key);
    inflight.set(key, promise);
    return promise;
  }

  const instance = {
    get,
    release,
    size: () => entries.size,
    /** Queued (not yet started) decodes, for tests. */
    queued: () => waiting.length,
    /**
     * Apply new ceilings from the resource budget. A lower entry cap evicts
     * at once (revoking what no mounted tile holds); a higher concurrency
     * starts queued decodes right away.
     */
    setLimits(limits: { maxEntries?: number; concurrency?: number }): void {
      if (limits.maxEntries !== undefined && limits.maxEntries >= 1) maxEntries = Math.floor(limits.maxEntries);
      if (limits.concurrency !== undefined && limits.concurrency >= 1) concurrency = Math.floor(limits.concurrency);
      trim();
      pump();
    },
    clear(): void {
      for (const url of entries.values()) revokeUrl(url);
      entries.clear();
      for (const url of deferredRevoke.values()) revokeUrl(url);
      deferredRevoke.clear();
      refcounts.clear();
    },
  };

  // Register so clearHeicCaches() (logout) can wipe this LRU.
  liveCaches.add(instance);

  return instance;
}
