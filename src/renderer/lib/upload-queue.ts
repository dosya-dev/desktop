/**
 * The Upload page's queue. It lives here and not in the page: leaving the page
 * neither stops the uploads nor loses sight of them, and coming back shows
 * them again. When the last one settles with nobody on the page, a message
 * says how it ended.
 */
import { toast } from "sonner";
import type { UploadQueueItem } from "@/components/upload/UploadQueueTree";
import { ApiError } from "@/lib/api-client";
import { t } from "@/lib/i18n";
import { LIBRARY_QUERY_ROOT } from "@/lib/library-request";
import { queryClient } from "@/lib/query-client";
import { currentBudget, subscribeBudget } from "@/lib/resource-budget";
import { SESSION_RESET_EVENT } from "@/lib/session-reset";
import { uploadFileInParts } from "@/lib/upload-in-parts";
import { holdWindow } from "@/lib/upload-run";
import { uploadTransport } from "@/lib/upload-transport";

/**
 * Files uploading at once: at most 3, and never more than the resource
 * budget's transfer ceiling (1 under critical memory pressure).
 */
export function maxConcurrentUploads(transferCeiling: number): number {
  return Math.max(1, Math.min(3, Math.floor(transferCeiling) || 1));
}

/**
 * How often the queue on screen catches up with the uploads. Progress events
 * arrive many times a second per file; re-rendering the whole queue (its
 * counts and its folder tree) on each one is what made a 10k-file drop crawl.
 */
const FLUSH_MS = 250;

// Uploads patch `items` (progress, status) without a render; `shown` is the
// snapshot on screen, refreshed at most every FLUSH_MS, or at once for a change
// the person made (add, remove, retry).
let items: UploadQueueItem[] = [];
let shown: UploadQueueItem[] = items;
let index = new Map<string, number>();
let paused = false;
let flushTimer: number | null = null;
/** A flush is owed: the window is hidden, nobody sees the queue, and no timer runs. */
let owed = false;

const pages = new Set<() => void>();
const controllers = new Map<string, AbortController>();
/** Ids taken by the scheduler. An item is marked "uploading" only once its upload starts. */
const claimed = new Set<string>();
/** Ids whose end was reported: each file is told once. */
const told = new Set<string>();
let inFlight = 0;
let scanFrom = 0;
let release: (() => void) | null = null;

export interface QueueStats {
  doneCount: number;
  errorCount: number;
  uploadingCount: number;
  pendingCount: number;
  totalBytes: number;
  uploadedBytes: number;
}

/** One pass over the queue, once per flush. */
export function queueStats(queue: readonly UploadQueueItem[]): QueueStats {
  const s: QueueStats = { doneCount: 0, errorCount: 0, uploadingCount: 0, pendingCount: 0, totalBytes: 0, uploadedBytes: 0 };
  for (const q of queue) {
    s.totalBytes += q.file.size;
    if (q.status === "done") { s.doneCount++; s.uploadedBytes += q.file.size; continue; }
    s.uploadedBytes += q.bytesUploaded;
    if (q.status === "error") s.errorCount++;
    else if (q.status === "uploading") s.uploadingCount++;
    else s.pendingCount++;
  }
  return s;
}

// ── What the page sees ──────────────────────────────────────

export const queueSnapshot = (): UploadQueueItem[] => shown;
export const queuePaused = (): boolean => paused;

export function subscribeQueue(page: () => void): () => void {
  pages.add(page);
  return () => { pages.delete(page); };
}

function flush(): void {
  if (flushTimer !== null) clearTimeout(flushTimer);
  flushTimer = null;
  owed = false;
  shown = items;
  // The Windows taskbar button fills with the queue (main ignores it elsewhere).
  // Only while something is left to do; a finished or empty queue clears it.
  const s = queueStats(items);
  const active = s.uploadingCount > 0 || (s.pendingCount > 0 && !paused);
  window.electronAPI?.setTaskbarUploadProgress?.(active ? { bytesTotal: s.totalBytes, bytesDone: s.uploadedBytes } : null);
  for (const page of [...pages]) page();
}

document.addEventListener("visibilitychange", () => {
  if (owed && document.visibilityState !== "hidden") flush();
});

/** Replace the whole queue (a structural change) and show it at once. */
function replace(next: UploadQueueItem[]): void {
  items = next;
  index = new Map(next.map((q, i) => [q.id, i]));
  flush();
}

/** Patch one item by id: O(1) into the live queue, shown on the next flush. */
function patch(id: string, updates: Partial<UploadQueueItem>): void {
  const i = index.get(id);
  if (i === undefined) return; // removed meanwhile
  // `items` may be the very array on screen: a rendered snapshot is never changed.
  if (items === shown) items = items.slice();
  items[i] = { ...items[i], ...updates };
  if (flushTimer !== null || owed) return;
  flushTimer = window.setTimeout(() => {
    flushTimer = null;
    if (document.visibilityState === "hidden") owed = true;
    else flush();
  }, FLUSH_MS);
}

// ── Uploading ───────────────────────────────────────────────

async function uploadOne(item: UploadQueueItem): Promise<void> {
  const controller = new AbortController();
  controllers.set(item.id, controller);
  patch(item.id, { status: "uploading", progress: 0, bytesUploaded: 0 });
  try {
    // Small files go up as one PUT; anything over 50 MB goes through the
    // resumable part API - the edge refuses any single body over 100 MB.
    const outcome = await uploadFileInParts(
      {
        file: item.file,
        fileName: item.file.name,
        mimeType: item.file.type,
        workspaceId: item.workspaceId,
        folderId: item.folderId,
        lastModifiedMs: item.file.lastModified,
        signal: controller.signal,
        onProgress: (bytes) => {
          const pct = item.file.size > 0 ? Math.round((bytes / item.file.size) * 100) : 100;
          patch(item.id, { progress: Math.min(100, pct), bytesUploaded: bytes });
        },
      },
      uploadTransport,
    );
    patch(item.id, { status: "done", progress: 100, bytesUploaded: item.file.size, fileId: outcome?.fileId ?? null });
  } catch (err: unknown) {
    if (controller.signal.aborted) {
      patch(item.id, { status: "pending", progress: 0, bytesUploaded: 0 });
    } else {
      const message = err instanceof Error ? err.message : t("common.error.uploadFailed");
      patch(item.id, { status: "error", error: message, errorRaw: err instanceof ApiError });
    }
  } finally {
    if (controllers.get(item.id) === controller) controllers.delete(item.id);
  }
}

/** Starts as many files as there are free slots, then looks whether anything is left. */
function pump(): void {
  while (!paused && inFlight < maxConcurrentUploads(currentBudget().transferCeiling)) {
    // From the last item claimed: a 10k-file queue is not rescanned from the
    // top for every slot that frees up.
    let next: UploadQueueItem | undefined;
    for (let n = 0; n < items.length; n++) {
      const at = (scanFrom + n) % items.length;
      if (items[at].status === "pending" && !claimed.has(items[at].id)) {
        next = items[at];
        scanFrom = at;
        break;
      }
    }
    if (!next) break;
    const { id } = next;
    claimed.add(id);
    inFlight++;
    void uploadOne(next).finally(() => {
      inFlight--;
      claimed.delete(id);
      pump();
    });
  }
  // A paused queue holds the window as well: it would be lost with it.
  if (inFlight > 0 || items.some((q) => q.status === "pending")) release ??= holdWindow();
  else settle();
}

/** Nothing is left to do: tell who is concerned, each file once. */
function settle(): void {
  release?.();
  release = null;
  const ended = items.filter((q) => !told.has(q.id));
  if (ended.length === 0) return;
  for (const q of ended) told.add(q.id);
  const done = ended.filter((q) => q.status === "done");
  // Main shows "Upload finished" with "Copy link" while no dosya window is in front.
  const byWorkspace = new Map<string, { fileIds: string[]; names: string[] }>();
  for (const q of done) {
    const group = byWorkspace.get(q.workspaceId) ?? { fileIds: [], names: [] };
    if (q.fileId) group.fileIds.push(q.fileId);
    group.names.push(q.file.name);
    byWorkspace.set(q.workspaceId, group);
  }
  for (const [workspaceId, g] of byWorkspace) window.electronAPI?.reportUploadFinished?.({ workspaceId, ...g });
  if (done.length > 0) {
    // An uploaded file belongs to the workspace-wide library too (photos,
    // videos, documents), which ["files"] does not partial-match.
    for (const root of ["files", LIBRARY_QUERY_ROOT, "dashboard"]) void queryClient.invalidateQueries({ queryKey: [root] });
  }
  if (pages.size > 0) return; // the page shows it
  if (done.length > 0) toast.success(t("common.status.uploaded"), { description: t("files.message.fileUploaded", { count: done.length }) });
  const failed = ended.length - done.length;
  if (failed > 0) toast.error(t("files.error.someUploadsFailed"), { description: t("files.error.fileCouldNotBeUploaded", { count: failed }) });
}

// A higher ceiling (pressure eased) fills the new slots straight away; a lower
// one simply starts nothing new until uploads drop below it.
subscribeBudget(() => { if (items.length > 0) pump(); });

// ── What the page asks for ──────────────────────────────────

export function addToQueue(more: readonly UploadQueueItem[]): void {
  replace([...items, ...more]);
  pump();
}

export function removeFromQueue(ids: readonly string[]): void {
  const gone = new Set(ids);
  replace(items.filter((q) => !gone.has(q.id)));
  for (const id of ids) controllers.get(id)?.abort();
  pump();
}

export function clearDoneUploads(): void {
  replace(items.filter((q) => q.status !== "done"));
}

/** Puts failed files back in line: the ones named, or all of them. */
export function retryUploads(ids?: readonly string[]): void {
  const again = ids && new Set(ids);
  replace(items.map((q) => {
    if (q.status !== "error" || (again && !again.has(q.id))) return q;
    told.delete(q.id);
    return { ...q, status: "pending", progress: 0, bytesUploaded: 0, error: undefined };
  }));
  pump();
}

/** Pausing lets the files on their way finish and starts no new one. */
export function pauseUploads(next: boolean): void {
  paused = next;
  flush();
  pump();
}

/** Stops the files on their way as well; they wait with the others. */
export function stopUploads(): void {
  paused = true;
  for (const c of controllers.values()) c.abort();
  replace(items.map((q) => (q.status === "uploading" ? { ...q, status: "pending", progress: 0, bytesUploaded: 0 } : q)));
}

/** Cancels everything and forgets it. */
export function clearQueue(): void {
  const running = [...controllers.values()];
  controllers.clear();
  paused = false;
  told.clear();
  // Emptied first: an aborted upload looks for the next one in line.
  replace([]);
  for (const c of running) c.abort();
  // Lets go of the window now, or when the last aborted upload has returned.
  pump();
}

window.addEventListener(SESSION_RESET_EVENT, clearQueue);
