/**
 * A small pool of `local-thumb.worker.ts` workers. Same shape as heic-pool
 * (workers spawned lazily through an injected `spawn`, so jsdom tests never
 * build a real Worker; idle workers are terminated), plus cancellation: an
 * aborted job leaves the queue, or tells its worker to abort the fetch.
 */
import type { PoolWorker } from "@/lib/heic-pool";

// Thumbnails whose source was smaller than the tile they were made for. They
// are fine to show and to keep on this device, but must not be uploaded as
// the server's tile-size thumbnail (other devices would get an upscale).
const undersized = new WeakSet<Blob>();

/** True when `blob` came from a source smaller than the requested tile size. */
export function isUndersizedLocalThumb(blob: Blob): boolean {
  return undersized.has(blob);
}

export interface LocalThumbPool {
  /** `maxBytes`: the largest original the worker may fetch (the budget's cap). */
  decode(url: string, size: number, signal?: AbortSignal, maxBytes?: number): Promise<Blob>;
  size: number;
  destroy(): void;
}

interface Job {
  id: number;
  url: string;
  size: number;
  maxBytes?: number;
  resolve: (b: Blob) => void;
  reject: (e: Error) => void;
  settled: boolean;
}

interface Entry {
  worker: PoolWorker;
  current: Job | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

function abortError(): Error {
  const err = new Error("Local thumbnail cancelled");
  err.name = "AbortError";
  return err;
}

export function createLocalThumbPool(opts: { spawn: () => PoolWorker; size: number; idleMs?: number }): LocalThumbPool {
  const { spawn, size } = opts;
  const idleMs = opts.idleMs ?? 30_000;
  const workers: Entry[] = [];
  const queue: Job[] = [];
  let nextId = 0;

  const settle = (job: Job, fn: () => void) => {
    if (job.settled) return;
    job.settled = true;
    fn();
  };

  function drop(entry: Entry): void {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
    entry.worker.terminate();
    const i = workers.indexOf(entry);
    if (i !== -1) workers.splice(i, 1);
  }

  function bind(entry: Entry): void {
    entry.worker.onmessage = (e) => {
      const { id, blob, error, small } = e.data as { id: number; blob?: Blob; error?: string; small?: boolean };
      const job = entry.current;
      if (!job || job.id !== id) return;
      entry.current = null;
      if (error !== undefined || !blob) settle(job, () => job.reject(new Error(error ?? "Local thumbnail failed")));
      else {
        if (small) undersized.add(blob);
        settle(job, () => job.resolve(blob));
      }
      pump();
      if (entry.current === null && workers.includes(entry)) {
        entry.idleTimer = setTimeout(() => drop(entry), idleMs);
        (entry.idleTimer as { unref?: () => void }).unref?.();
      }
    };
    const crash = () => {
      const job = entry.current;
      entry.current = null;
      if (job) settle(job, () => job.reject(new Error("Local thumbnail worker crashed")));
      drop(entry);
      pump();
    };
    entry.worker.onerror = crash;
    entry.worker.onmessageerror = crash;
  }

  function pump(): void {
    while (queue.length > 0) {
      let entry = workers.find((w) => w.current === null);
      if (!entry) {
        if (workers.length >= size) return;
        let worker: PoolWorker;
        try {
          worker = spawn();
        } catch (err) {
          const job = queue.shift()!;
          settle(job, () => job.reject(err instanceof Error ? err : new Error("Worker spawn failed")));
          continue;
        }
        entry = { worker, current: null, idleTimer: null };
        bind(entry);
        workers.push(entry);
      }
      if (entry.idleTimer) clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
      const job = queue.shift()!;
      entry.current = job;
      entry.worker.postMessage({ type: "decode", id: job.id, url: job.url, size: job.size, maxBytes: job.maxBytes });
    }
  }

  function decode(url: string, jobSize: number, signal?: AbortSignal, maxBytes?: number): Promise<Blob> {
    return new Promise<Blob>((resolve, reject) => {
      if (signal?.aborted) return reject(abortError());
      const job: Job = { id: ++nextId, url, size: jobSize, maxBytes, resolve, reject, settled: false };
      signal?.addEventListener(
        "abort",
        () => {
          const queued = queue.indexOf(job);
          if (queued !== -1) queue.splice(queued, 1);
          const running = workers.find((w) => w.current === job);
          // The worker keeps its slot until it answers, so a cancelled job
          // never lets two decodes share one worker.
          if (running) running.worker.postMessage({ type: "cancel", id: job.id });
          settle(job, () => reject(abortError()));
        },
        { once: true },
      );
      queue.push(job);
      pump();
    });
  }

  function destroy(): void {
    for (const entry of [...workers]) {
      const job = entry.current;
      entry.current = null;
      if (job) settle(job, () => job.reject(new Error("Local thumbnail pool destroyed")));
      drop(entry);
    }
    for (const job of queue.splice(0)) settle(job, () => job.reject(new Error("Local thumbnail pool destroyed")));
  }

  return { decode, size, destroy };
}
