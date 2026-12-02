/**
 * Sends a thumbnail this device made back to the server, so other devices
 * get a stored thumbnail instead of a 415:
 * `PUT /api/files/:id/thumb?w=<size>&v=<version>` with the WebP body.
 *
 * Fire and forget, one request at a time, and only while memory pressure is
 * "normal" (a job offered under pressure is skipped, a queued one waits;
 * elevated pressure keeps at most 20 waiting, critical none).
 * 201 stored; 409 (stale version, server makes its own, already there),
 * 403 (no upload_files), 415 and 422 are final, as is any other 4xx. 413
 * (over 64 KB at 256, 160 KB at 512) is re-encoded once at a lower quality
 * when `reencode` is given. 404 and 405 mean this server has no such
 * endpoint, so uploads stop for the session. A network error or 5xx is
 * tried once more later: the job goes back in the queue, held until its
 * retry delay passes, so it still counts against the queue cap and the
 * pressure trim drops it like any other waiting job.
 */
import type { PressureLevel } from "../../main/resource-budget";

export interface ThumbUploadJob {
  fileId: string;
  version: number;
  size: number;
  blob: Blob;
}

interface Queued extends ThumbUploadJob {
  key: string;
  retried: boolean;
  reencoded: boolean;
  /** Waiting out its retry delay: in the queue, but not sendable yet. */
  held?: boolean;
}

export interface ThumbUploaderOptions {
  url: (job: ThumbUploadJob) => string;
  pressure: () => PressureLevel;
  /** Called with a listener that runs whenever the budget changes. */
  subscribe?: (onChange: () => void) => () => void;
  fetchImpl?: typeof fetch;
  retryDelayMs?: number;
  schedule?: (fn: () => void, ms: number) => void;
  /** Oldest jobs are dropped past this many waiting (fewer under memory pressure, see queueCap). */
  maxQueue?: number;
  /** Uploaded or refused keys remembered, so a remount does not offer the same thumbnail twice. */
  maxSeen?: number;
  /** Makes a smaller WebP after a 413. Without it a 413 is final. */
  reencode?: (blob: Blob, size: number) => Promise<Blob>;
}

export function createThumbUploader(opts: ThumbUploaderOptions) {
  const doFetch = opts.fetchImpl ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const retryDelayMs = opts.retryDelayMs ?? 60_000;
  const schedule =
    opts.schedule ??
    ((fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      (t as { unref?: () => void }).unref?.();
    });
  const maxQueue = opts.maxQueue ?? 100;
  const maxSeen = opts.maxSeen ?? 5_000;

  const queue: Queued[] = [];
  // An LRU of keys (insertion order, oldest first), so a long session's
  // scrolling cannot grow it without bound.
  const seen = new Set<string>();
  const markSeen = (key: string) => {
    seen.delete(key);
    seen.add(key);
    while (seen.size > maxSeen) seen.delete(seen.values().next().value as string);
  };

  // Each waiting job holds its WebP. Under pressure fewer wait: a handful
  // when elevated, none when critical. A dropped job forgets its key, so the
  // tile offers it again on a later visit.
  const queueCap = () => {
    const p = opts.pressure();
    return p === "critical" ? 0 : p === "elevated" ? Math.min(maxQueue, 20) : maxQueue;
  };
  const trimQueue = () => {
    const cap = queueCap();
    while (queue.length > cap) seen.delete(queue.shift()!.key);
  };
  let inflight = false;
  let unsupported = false;
  // Bumped on reset, so a request or retry from before a sign-out is ignored.
  let epoch = 0;

  opts.subscribe?.(() => {
    trimQueue();
    pump();
  });

  function pump(): void {
    if (inflight || unsupported || queue.length === 0) return;
    if (opts.pressure() !== "normal") return;
    const next = queue.findIndex((j) => !j.held);
    if (next < 0) return;
    const [job] = queue.splice(next, 1);
    inflight = true;
    const mine = epoch;
    void send(job).finally(() => {
      if (mine !== epoch) return;
      inflight = false;
      pump();
    });
  }

  async function send(job: Queued): Promise<void> {
    const mine = epoch;
    let status: number | null = null;
    try {
      const res = await doFetch(opts.url(job), {
        method: "PUT",
        body: job.blob,
        headers: { "Content-Type": "image/webp" },
        credentials: "include",
      });
      status = res.status;
    } catch {
      status = null;
    }
    if (mine !== epoch) return;
    if (status === 404 || status === 405) {
      unsupported = true;
      queue.length = 0;
      return;
    }
    if (status === 413 && opts.reencode && !job.reencoded) {
      job.reencoded = true;
      try {
        const smaller = await opts.reencode(job.blob, job.size);
        if (mine !== epoch || unsupported) return;
        queue.unshift({ ...job, blob: smaller });
      } catch {
        // could not shrink it: give up on this one
      }
      return;
    }
    if (status !== null && status < 500) return; // 2xx, 409, 403, 413, 415, 422: final
    if (job.retried) return;
    job.retried = true;
    job.held = true;
    queue.push(job);
    trimQueue();
    schedule(() => {
      // A trim or a reset may have dropped it meanwhile; then this is a no-op.
      job.held = false;
      if (mine !== epoch || unsupported) return;
      pump();
    }, retryDelayMs);
  }

  return {
    enqueue(job: ThumbUploadJob): void {
      if (unsupported) return;
      if (!(job.version >= 1)) return;
      const key = `${job.fileId}:${job.version}:${job.size}`;
      if (seen.has(key)) return;
      if (opts.pressure() !== "normal") return;
      markSeen(key);
      queue.push({ ...job, key, retried: false, reencoded: false });
      trimQueue();
      pump();
    },
    /** Jobs waiting (not the one in flight). */
    pending: () => queue.length,
    isInflight: () => inflight,
    isUnsupported: () => unsupported,
    reset(): void {
      epoch++;
      queue.length = 0;
      seen.clear();
      inflight = false;
      // `unsupported` stays: it is about the server, not the account.
    },
  };
}

export type ThumbUploader = ReturnType<typeof createThumbUploader>;
