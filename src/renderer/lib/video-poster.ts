// Ported from apps/web/src/lib/video-poster.ts - keep in sync with the web copy.
import { apiBase } from "@/lib/api-client";
import { fileRawUrl } from "@/lib/file-url";
import { currentBudget, subscribeBudget } from "@/lib/resource-budget";

/**
 * Video posters in the browser.
 *
 * The API cannot pull a frame out of a video, so clients make one and store
 * it (PUT /api/files/:id/poster); /thumb then serves it to everyone. A card
 * asks /thumb first. When that 404s, this grabs a frame here: a muted,
 * credentialed <video> reads only the ranges of /raw it needs to seek to one
 * second, the frame is drawn into a 640px canvas, and the JPEG is shown at
 * once and offered to the server so no client has to do it again.
 *
 * A codec the browser cannot play (HEVC in some Chromes) simply fails; the
 * card keeps its plain plate.
 */

export const POSTER_EDGE = 640;
const FRAME_AT_S = 1;
const GRAB_TIMEOUT_MS = 20_000;

export interface PosterTarget {
  id: string;
  current_version?: number | null;
}

function versionOf(f: PosterTarget): number {
  return f.current_version && f.current_version > 0 ? f.current_version : 1;
}

/** Draw one frame of `src` into a JPEG no larger than POSTER_EDGE. Null when the browser cannot. */
export function grabFrame(src: string, signal?: AbortSignal): Promise<Blob | null> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(null);
    const video = document.createElement("video");
    let done = false;
    const onAbort = () => finish(null);
    const finish = (blob: Blob | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      // Detach the source so the browser drops the connection and its buffer.
      video.removeAttribute("src");
      video.load();
      resolve(blob);
    };
    const timer = setTimeout(() => finish(null), GRAB_TIMEOUT_MS);
    // The card scrolled away or unmounted: stop reading the video now.
    signal?.addEventListener("abort", onAbort, { once: true });

    video.crossOrigin = "use-credentials"; // the canvas stays readable, and the cookie rides along
    video.muted = true;
    video.playsInline = true;
    video.preload = "metadata";
    video.onerror = () => finish(null);
    video.onloadedmetadata = () => {
      // A clip shorter than two seconds: the middle, not past the end.
      const d = Number.isFinite(video.duration) ? video.duration : 0;
      video.currentTime = d > 0 ? Math.min(FRAME_AT_S, d / 2) : 0;
    };
    video.onseeked = () => {
      const w = video.videoWidth;
      const h = video.videoHeight;
      if (!w || !h) return finish(null);
      const scale = Math.min(1, POSTER_EDGE / Math.max(w, h));
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(w * scale);
      canvas.height = Math.round(h * scale);
      const ctx = canvas.getContext("2d");
      if (!ctx) return finish(null);
      try {
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        canvas.toBlob((b) => finish(b), "image/jpeg", 0.7);
      } catch {
        finish(null); // a tainted canvas: the response carried no CORS grant
      }
    };
    video.src = src;
  });
}

/**
 * Store a poster for every client. Best effort: a viewer without upload
 * rights gets a 403, a stale version a 409, and either way this tab already
 * shows its own frame. The server keeps the first poster it is given.
 */
export async function storePoster(f: PosterTarget, jpeg: Blob): Promise<void> {
  // Under critical memory pressure the upload waits for another viewer: it
  // is a courtesy to other clients, never needed for this tab's own card.
  if (currentBudget().pressure === "critical") return;
  try {
    await fetch(`${apiBase()}/api/files/${encodeURIComponent(f.id)}/poster?version=${versionOf(f)}`, {
      method: "PUT",
      credentials: "include",
      headers: { "Content-Type": "image/jpeg" },
      body: jpeg,
    });
  } catch {
    // Offline or refused; the next viewer tries again.
  }
}

// Posters made in this tab, by file version: an LRU capped by the resource
// budget (videoPosterEntries). A null result (the codec could not play) is
// remembered too, so a card does not retry a hopeless grab on every mount.
// An evicted URL is revoked, unless a mounted card still holds it, in which
// case the revoke waits for that card's release.
const made = new Map<string, string | null>();
const holders = new Map<string, number>();
const deferredRevoke = new Map<string, string>();

interface Job {
  key: string;
  promise: Promise<string | null>;
  controller: AbortController;
  /** Callers still waiting on this grab; at zero the grab is abandoned. */
  waiters: number;
  started: boolean;
  start: () => void;
  settle: (url: string | null) => void;
}
const inflight = new Map<string, Job>();
let running = 0;
const queue: Job[] = [];
// Bumped by clearPosters(): a grab started before a logout must not touch
// the counters or the LRU of the session after it.
let generation = 0;

function limit(): number {
  return Math.max(1, currentBudget().videoPosterConcurrency);
}

function pump(): void {
  while (running < limit() && queue.length > 0) queue.shift()!.start();
}

function remember(key: string, url: string | null): void {
  made.delete(key);
  made.set(key, url);
  trimPosters();
}

/** Evict down to the budget's cap, revoking URLs nobody displays. */
export function trimPosters(max = currentBudget().videoPosterEntries): void {
  while (made.size > Math.max(0, max)) {
    const lru = made.keys().next().value as string;
    const url = made.get(lru);
    made.delete(lru);
    if (!url) continue;
    if ((holders.get(lru) ?? 0) > 0) deferredRevoke.set(lru, url);
    else URL.revokeObjectURL(url);
  }
}

function keyOf(f: PosterTarget): string {
  return `${f.id}:${versionOf(f)}`;
}

/**
 * An object URL of a poster made in this tab, or null. Repeat calls for the
 * same version (a re-render, a second card) share one grab and its result.
 *
 * Each call takes a hold on the result; balance it with releasePoster() when
 * the card unmounts. Aborting `signal` withdraws this caller: when no caller
 * is left, a queued grab is dropped and a running one is stopped, and the
 * promise settles with null.
 */
export function ensurePoster(f: PosterTarget, signal?: AbortSignal): Promise<string | null> {
  const key = keyOf(f);
  holders.set(key, (holders.get(key) ?? 0) + 1);
  if (made.has(key)) {
    const url = made.get(key)!;
    made.delete(key);
    made.set(key, url); // most recently used
    return Promise.resolve(url);
  }
  let job = inflight.get(key);
  // A grab every earlier card abandoned is winding down: start a fresh one.
  if (job?.controller.signal.aborted) job = undefined;
  // Under critical memory pressure no new grab starts (a <video> element and
  // a decoded frame each). Nothing is remembered, so the card tries again on
  // its next mount once pressure eases.
  if (!job && currentBudget().pressure === "critical") return Promise.resolve(null);
  if (!job) {
    const controller = new AbortController();
    let resolveJob!: (v: string | null) => void;
    const promise = new Promise<string | null>((r) => { resolveJob = r; });
    const created: Job = {
      key,
      promise,
      controller,
      waiters: 0,
      started: false,
      settle: (url) => resolveJob(url),
      start: () => {
        created.started = true;
        running++;
        const gen = generation;
        void (async () => {
          let url: string | null = null;
          try {
            const jpeg = await grabFrame(fileRawUrl({ fileId: f.id, version: versionOf(f) }), controller.signal);
            if (jpeg && !controller.signal.aborted) {
              void storePoster(f, jpeg);
              url = URL.createObjectURL(jpeg);
            }
          } catch {
            url = null;
          } finally {
            if (gen === generation) {
              running--;
              if (inflight.get(key) === created) inflight.delete(key);
              // An abandoned grab proves nothing about the video: do not remember it.
              if (!controller.signal.aborted) remember(key, url);
              resolveJob(url);
              pump();
            } else {
              if (url) URL.revokeObjectURL(url);
              resolveJob(null);
            }
          }
        })();
      },
    };
    job = created;
    inflight.set(key, job);
    queue.push(job);
  }
  const theJob = job;
  theJob.waiters++;
  if (signal) {
    const withdraw = () => {
      theJob.waiters--;
      if (theJob.waiters > 0 || theJob.controller.signal.aborted) return;
      theJob.controller.abort();
      if (!theJob.started) {
        const i = queue.indexOf(theJob);
        if (i >= 0) queue.splice(i, 1);
        inflight.delete(key);
        theJob.settle(null);
      }
    };
    if (signal.aborted) withdraw();
    else signal.addEventListener("abort", withdraw, { once: true });
  }
  pump();
  return theJob.promise;
}

/** Let go of a hold taken by ensurePoster(). */
export function releasePoster(f: PosterTarget): void {
  const key = keyOf(f);
  const n = (holders.get(key) ?? 0) - 1;
  if (n > 0) {
    holders.set(key, n);
    return;
  }
  holders.delete(key);
  const dead = deferredRevoke.get(key);
  if (dead) {
    deferredRevoke.delete(key);
    URL.revokeObjectURL(dead);
  }
}

/** Posters kept in memory, for tests. */
export function posterCount(): number {
  return made.size;
}

// A lower cap (a small machine, or memory pressure) evicts at once.
subscribeBudget((b) => {
  trimPosters(b.videoPosterEntries);
  pump();
});

/**
 * Forget every poster (logout): revoke every URL, held or not, stop the
 * running grabs and drop the queued ones. Posters are frames of one
 * account's videos, so none may outlive the session.
 */
export function clearPosters(): void {
  generation++;
  for (const url of made.values()) if (url) URL.revokeObjectURL(url);
  made.clear();
  for (const url of deferredRevoke.values()) URL.revokeObjectURL(url);
  deferredRevoke.clear();
  holders.clear();
  for (const job of inflight.values()) {
    job.controller.abort();
    if (!job.started) job.settle(null);
  }
  inflight.clear();
  running = 0;
  queue.length = 0;
}

/** Test seam. */
export function __resetPosters(): void {
  clearPosters();
}
