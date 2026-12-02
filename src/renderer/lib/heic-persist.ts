// Ported from apps/web/src/lib/heic-persist.ts - keep in sync with the web copy.
/**
 * Persistent stores for decoded HEIC thumbnails and locally made raster
 * thumbnails, backed by the Cache API.
 *
 * The in-memory LRU in `heic-cache.ts` is wiped on every page reload, so without
 * this a refresh re-downloads each ~5MB original and re-runs the ~1s WASM decode
 * for every visible 24MP photo. The Cache API survives reloads, so a
 * previously-decoded thumbnail is served instantly with no network and no decode.
 *
 * Everything here degrades gracefully: if the Cache API is unavailable (private
 * mode, disabled storage, quota errors), reads return null and writes are no-ops,
 * so the pipeline simply falls back to decoding - never throws.
 */

/** Cache API store for decoded HEIC thumbnails. */
export const HEIC_PERSIST_CACHE = 'heic-thumbs-v1';
/** Cache API store for raster thumbnails made on this device (the 415 path). */
export const RASTER_PERSIST_CACHE = 'raster-thumbs-v1';
/** Every store this module writes, so logout can delete them all. */
export const PERSIST_CACHE_NAMES = [HEIC_PERSIST_CACHE, RASTER_PERSIST_CACHE] as const;

/**
 * Cap the number of stored thumbnails so a store can't grow without bound.
 * Rasters get their own store and their own, larger cap: a library scroll
 * makes hundreds of them, and sharing the HEIC store's 400 slots meant they
 * evicted every decoded HEIC (each of which cost a ~1 s WASM decode).
 */
const HEIC_MAX_ENTRIES = 400;
const RASTER_MAX_ENTRIES = 1500;

/** Pruning waits this long after the last write, so a batch of puts prunes once. */
const PRUNE_DELAY_MS = 2_000;

/** A synthetic same-origin request URL for a cache key (Cache API keys are Requests). */
function keyToRequest(key: string): string {
  return `https://heic-thumb.local/${encodeURIComponent(key)}`;
}

/**
 * Bumped by logout (clearHeicCaches) when it deletes the stores. A put that
 * started before the bump must not land after it: `caches.open` would
 * recreate the deleted store and the old account's thumbnail would be back
 * on disk for the next one.
 */
let epoch = 0;

/** Logout: every put already in flight is dropped (see `epoch`). */
export function bumpPersistEpoch(): void {
  epoch++;
}

/** For tests. */
export function persistEpoch(): number {
  return epoch;
}

async function openCache(name: string): Promise<Cache | null> {
  try {
    if (typeof caches === 'undefined') return null;
    return await caches.open(name);
  } catch {
    return null;
  }
}

export interface PersistStore {
  /** The persisted thumbnail blob for `key`, or null on miss / any failure. Never rejects. */
  get(key: string): Promise<Blob | null>;
  /** Fire and forget; swallows every error. */
  put(key: string, blob: Blob): void;
}

export function createPersistStore(name: string, maxEntries: number, pruneDelayMs = PRUNE_DELAY_MS): PersistStore {
  let pruneTimer: ReturnType<typeof setTimeout> | null = null;

  // keys() lists every entry, so it is not run per write: a scroll writes a
  // thumbnail per tile, and each prune walked the whole store. The first
  // write of a batch schedules one prune; later writes ride along.
  const schedulePrune = () => {
    if (pruneTimer) return;
    pruneTimer = setTimeout(() => {
      pruneTimer = null;
      const started = epoch;
      void (async () => {
        const cache = await openCache(name);
        if (cache && started === epoch) await pruneToCap(cache, maxEntries);
      })();
    }, pruneDelayMs);
  };

  return {
    async get(key) {
      try {
        const cache = await openCache(name);
        if (!cache) return null;
        const res = await cache.match(keyToRequest(key));
        if (!res) return null;
        return await res.blob();
      } catch {
        return null;
      }
    },
    put(key, blob) {
      const started = epoch;
      void (async () => {
        try {
          const cache = await openCache(name);
          if (!cache || started !== epoch) return;
          const req = keyToRequest(key);
          await cache.put(req, new Response(blob));
          // Logout ran while the put was writing: take it back out.
          if (started !== epoch) {
            await cache.delete(req);
            return;
          }
          schedulePrune();
        } catch {
          // ignore - persistence is best-effort
        }
      })();
    },
  };
}

/**
 * Bounds the cache size. Cache API `keys()` returns entries in insertion order,
 * so the oldest-written are at the front - delete from there until under the cap.
 */
async function pruneToCap(cache: Cache, maxEntries: number): Promise<void> {
  try {
    const keys = await cache.keys();
    const over = keys.length - maxEntries;
    for (let i = 0; i < over; i++) {
      await cache.delete(keys[i]);
    }
  } catch {
    // ignore
  }
}

const heicStore = createPersistStore(HEIC_PERSIST_CACHE, HEIC_MAX_ENTRIES);
const rasterStore = createPersistStore(RASTER_PERSIST_CACHE, RASTER_MAX_ENTRIES);

/** Returns the persisted HEIC thumbnail blob for `key`, or null on miss / any failure. */
export function persistGet(key: string): Promise<Blob | null> {
  return heicStore.get(key);
}

/**
 * Stores a HEIC thumbnail under `key`. Fire-and-forget: kicks off async work
 * and swallows every error so it can never delay or break the preview it just decoded.
 */
export function persistPut(key: string, blob: Blob): void {
  heicStore.put(key, blob);
}

/** The raster store's get (locally made thumbnails). */
export function rasterPersistGet(key: string): Promise<Blob | null> {
  return rasterStore.get(key);
}

/** The raster store's put (locally made thumbnails). */
export function rasterPersistPut(key: string, blob: Blob): void {
  rasterStore.put(key, blob);
}
