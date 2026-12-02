/**
 * Thumbnails the renderer makes itself, as object URLs. Built like
 * heic-cache: concurrent requests for one tile share a decode, only
 * `concurrency` run at once, and an LRU of `maxEntries` URLs revokes what
 * it drops (deferred while a mounted tile still shows it).
 *
 * Two additions. Every decode can be cancelled: when the last tile holding a
 * request lets go, a queued job leaves the queue and a running one aborts its
 * fetch. And a freshly made thumbnail (not one read back from the persistent
 * store) is passed to `onFresh`, so it can be uploaded for other devices.
 */
import { fileRawUrl, type FileRef } from "@/lib/file-url";

export interface LocalThumbRequest extends FileRef {
  /** Longest edge of the thumbnail, px (the tile's 256 or 512). */
  size: number;
}

export type LocalThumbDecoder = (rawUrl: string, size: number, signal: AbortSignal) => Promise<Blob>;

export function localThumbKey({ fileId, version, size }: LocalThumbRequest): string {
  return `raster:${fileId}:${version ?? 0}:${size}`;
}

export interface LocalThumbCacheOptions {
  decoder: LocalThumbDecoder;
  maxEntries?: number;
  concurrency?: number;
  createUrl?: (blob: Blob) => string;
  revokeUrl?: (url: string) => void;
  /** Must never reject; null on a miss or any failure. */
  persistGet?: (key: string) => Promise<Blob | null>;
  /** Fire and forget; must swallow its own errors. */
  persistPut?: (key: string, blob: Blob) => void;
  /** A thumbnail this session decoded (not a persisted hit). */
  onFresh?: (req: LocalThumbRequest, blob: Blob) => void;
}

function abortError(): Error {
  const err = new Error("Local thumbnail cancelled");
  err.name = "AbortError";
  return err;
}

interface Job {
  key: string;
  req: LocalThumbRequest;
  ac: AbortController;
  promise: Promise<string>;
  resolve: (url: string) => void;
  reject: (err: Error) => void;
  started: boolean;
}

export function createLocalThumbCache(opts: LocalThumbCacheOptions) {
  let maxEntries = opts.maxEntries ?? 60;
  let concurrency = opts.concurrency ?? 2;
  const createUrl = opts.createUrl ?? ((b: Blob) => URL.createObjectURL(b));
  const revokeUrl = opts.revokeUrl ?? ((u: string) => URL.revokeObjectURL(u));

  // Insertion order: the first key is the least recently used.
  const entries = new Map<string, string>();
  const refcounts = new Map<string, number>();
  const deferredRevoke = new Map<string, string>();
  const jobs = new Map<string, Job>();
  const waiting: Job[] = [];
  let active = 0;

  function trim(): void {
    while (entries.size > maxEntries) {
      const lru = entries.keys().next().value as string;
      const dead = entries.get(lru)!;
      entries.delete(lru);
      if ((refcounts.get(lru) ?? 0) > 0) deferredRevoke.set(lru, dead);
      else revokeUrl(dead);
    }
  }

  function pump(): void {
    while (active < concurrency && waiting.length > 0) run(waiting.shift()!);
  }

  async function run(job: Job): Promise<void> {
    job.started = true;
    active++;
    try {
      // A file opened with an unlock token (`query`) is a full-lock file: its
      // thumbnail lives in memory for this session only, never on disk.
      const persist = !job.req.query;
      let blob = persist && opts.persistGet ? await opts.persistGet(job.key) : null;
      let fresh = false;
      if (!blob) {
        job.ac.signal.throwIfAborted();
        blob = await opts.decoder(fileRawUrl(job.req), job.req.size, job.ac.signal);
        fresh = true;
      }
      job.ac.signal.throwIfAborted();
      if (fresh) {
        if (persist) opts.persistPut?.(job.key, blob);
        opts.onFresh?.(job.req, blob);
      }
      const url = createUrl(blob);
      entries.set(job.key, url);
      trim();
      job.resolve(url);
    } catch (err) {
      job.reject(job.ac.signal.aborted ? abortError() : err instanceof Error ? err : new Error(String(err)));
    } finally {
      active--;
      if (jobs.get(job.key) === job) jobs.delete(job.key);
      pump();
    }
  }

  function get(req: LocalThumbRequest): Promise<string> {
    const key = localThumbKey(req);
    refcounts.set(key, (refcounts.get(key) ?? 0) + 1);

    const cached = entries.get(key);
    if (cached !== undefined) {
      entries.delete(key);
      entries.set(key, cached);
      return Promise.resolve(cached);
    }
    // Evicted while a tile still showed it: the URL is alive, parked for a
    // revoke on its last release. Take it back rather than decode again.
    const parked = deferredRevoke.get(key);
    if (parked !== undefined) {
      deferredRevoke.delete(key);
      entries.set(key, parked);
      trim();
      return Promise.resolve(parked);
    }
    const pending = jobs.get(key);
    if (pending) return pending.promise;

    let resolve!: (url: string) => void;
    let reject!: (err: Error) => void;
    const promise = new Promise<string>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    // A cancelled job's rejection is expected; never let it go unhandled.
    promise.catch(() => {});
    const job: Job = { key, req, ac: new AbortController(), promise, resolve, reject, started: false };
    jobs.set(key, job);
    waiting.push(job);
    pump();
    return promise;
  }

  function release(req: LocalThumbRequest): void {
    const key = localThumbKey(req);
    const n = (refcounts.get(key) ?? 0) - 1;
    if (n > 0) {
      refcounts.set(key, n);
      return;
    }
    refcounts.delete(key);
    const job = jobs.get(key);
    if (job) {
      jobs.delete(key);
      if (!job.started) {
        waiting.splice(waiting.indexOf(job), 1);
        job.reject(abortError());
      } else {
        job.ac.abort();
      }
    }
    const dead = deferredRevoke.get(key);
    if (dead !== undefined) {
      deferredRevoke.delete(key);
      revokeUrl(dead);
    }
  }

  return {
    get,
    release,
    size: () => entries.size,
    /** Jobs waiting for a slot. */
    queued: () => waiting.length,
    /** Jobs running now. */
    running: () => active,
    setLimits(limits: { maxEntries?: number; concurrency?: number }): void {
      if (limits.maxEntries !== undefined && limits.maxEntries >= 1) maxEntries = Math.floor(limits.maxEntries);
      if (limits.concurrency !== undefined && limits.concurrency >= 1) concurrency = Math.floor(limits.concurrency);
      trim();
      pump();
    },
    clear(): void {
      for (const job of jobs.values()) job.ac.abort();
      for (const job of waiting.splice(0)) job.reject(abortError());
      jobs.clear();
      for (const url of entries.values()) revokeUrl(url);
      entries.clear();
      for (const url of deferredRevoke.values()) revokeUrl(url);
      deferredRevoke.clear();
      refcounts.clear();
    },
  };
}

export type LocalThumbCache = ReturnType<typeof createLocalThumbCache>;
