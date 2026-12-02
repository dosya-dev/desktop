/**
 * Guards around the one irreversible thing the engine does: deleting.
 *
 * Field report 2026-09-02 (desktop #2). The reconciler already refused to
 * apply an implausibly large share of deletions in one cycle, but the rule
 * lived inline in two places and the watcher-driven push path had no copy of
 * it at all - an unplugged external drive fanned out to a batch delete of
 * every cloud copy. Local deletes were also a bare unlink, so a wrong one was
 * gone for good. This module is the single home of both rules.
 *
 * Electron-free and a leaf (type-only or no sibling imports) so `node --test`
 * can load it; the engine injects the OS trash call.
 */

/**
 * The reconciler's valve, verbatim: deleting more than 5 files AND more than
 * half of what the pair tracks is far more likely to be a partial scan, an
 * incomplete snapshot or a vanished volume than a real decision. Tiny pairs
 * (10 tracked files or fewer) are exempt - there, deleting half is ordinary.
 */
export function exceedsDeletionThreshold(deleteCount: number, storedCount: number): boolean {
  return storedCount > 10 && deleteCount > 5 && deleteCount > storedCount * 0.5;
}

export interface TrackedFileRef {
  remoteId: string;
  localPath: string;
}

export interface LocalDeletionEvent {
  type: "unlink" | "unlinkDir";
  /** Relative to the pair root, forward slashes. */
  relPath: string;
}

/**
 * One materialised, prefix-searchable view of what a pair tracks.
 *
 * Built ONCE per watcher batch. The callbacks it replaces each did
 * `[...index.iterFiles(pairId)]` per call, and one of them was called twice
 * per unlinkDir - so deciding a batch of N events over M tracked files cost
 * O(N x M) index reads before a single delete was issued (fix round 1, F3).
 * Sorted arrays plus binary search make it O(M log M) once and O(log M + k)
 * per query.
 */
export interface TrackedSnapshot {
  /** The tracked file at exactly this relative path, if any. */
  fileByPath(relPath: string): TrackedFileRef | undefined;
  /** Every tracked file whose path starts with `prefix` (a rel dir plus "/"). */
  filesUnder(prefix: string): TrackedFileRef[];
  /** Every tracked folder rel path strictly under `prefix`. */
  foldersUnder(prefix: string): string[];
  /** Whether this exact folder path is tracked. */
  hasFolder(relPath: string): boolean;
}

/** Index of the first element >= `key` in a sorted array of paths. */
function lowerBound(sorted: readonly string[], key: string): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid] < key) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function trackedSnapshot(
  files: Iterable<TrackedFileRef>,
  folders: Iterable<string>,
): TrackedSnapshot {
  const byPath = new Map<string, TrackedFileRef>();
  for (const f of files) byPath.set(f.localPath, f);
  const filePaths = [...byPath.keys()].sort();
  const folderSet = new Set(folders);
  const folderPaths = [...folderSet].sort();

  /** The contiguous run of sorted paths that start with `prefix`. */
  const range = (sorted: readonly string[], prefix: string): string[] => {
    const out: string[] = [];
    for (let i = lowerBound(sorted, prefix); i < sorted.length; i++) {
      if (!sorted[i].startsWith(prefix)) break; // sorted: the run ended
      out.push(sorted[i]);
    }
    return out;
  };

  return {
    fileByPath: (relPath) => byPath.get(relPath),
    filesUnder: (prefix) => range(filePaths, prefix).map((p) => byPath.get(p)!),
    foldersUnder: (prefix) => range(folderPaths, prefix),
    hasFolder: (relPath) => folderSet.has(relPath),
  };
}

/**
 * What a watcher batch would delete from the cloud, counted BEFORE anything
 * is deleted. Chokidar reports a removed tree as one unlink per file plus one
 * unlinkDir per directory, in no guaranteed order, so the old per-event
 * handling had already deleted most files one by one before the directory
 * event could be judged. Files are deduped by remote id.
 */
export function collectLocalDeletions(
  events: LocalDeletionEvent[],
  tracked: TrackedSnapshot,
): { files: TrackedFileRef[]; folders: string[] } {
  const files = new Map<string, TrackedFileRef>();
  const folders = new Set<string>();
  for (const ev of events) {
    if (ev.type === "unlink") {
      const f = tracked.fileByPath(ev.relPath);
      if (f) files.set(f.remoteId, f);
      continue;
    }
    const prefix = ev.relPath + "/";
    for (const f of tracked.filesUnder(prefix)) files.set(f.remoteId, f);
    // One query per unlinkDir, not two: the folder itself is checked against
    // the snapshot's set rather than by searching its own prefix again.
    for (const rel of tracked.foldersUnder(prefix)) folders.add(rel);
    if (tracked.hasFolder(ev.relPath)) folders.add(ev.relPath);
  }
  return { files: [...files.values()], folders: [...folders] };
}

/** Held files kept by path for display; the rest are only counted. */
export const HELD_SAMPLE_MAX = 1000;

/**
 * A row adopted from the server listing and never confirmed on disk: mtime
 * 0 is the adoption sentinel unless a real stat said 0 (onDisk, a 1970
 * file). planner.ts and download-guard.ts keep the same one-line rule (they
 * must stay leaves); types.ts documents the field.
 */
export function isAdoptedRecord(record: { localMtimeMs: number; onDisk?: boolean }): boolean {
  return record.localMtimeMs === 0 && record.onDisk !== true;
}

/**
 * Ledger kinds that can mean the file was never written here: a download
 * that did not complete, a remote file whose folder is unknown or missing,
 * a name the disk cannot hold (case collision, unsafe path).
 */
const NEVER_WRITTEN_KINDS: ReadonlySet<string> = new Set([
  "download", "case-collision", "unsafe-path", "missing-parent", "unknown-parent",
]);

/**
 * Whether a tracked row's file was never on this computer, so its absence
 * from disk is a download that has not happened (or failed), never a
 * deletion the user made.
 *
 *  - an adopted row (isAdoptedRecord): what the server listing said, never
 *    confirmed on disk.
 *  - an open error of a kind that means "never written here" (above).
 *  - an open error with no kind: written before kinds existed, or rewritten
 *    by an older app. It keeps the old caution (anything but a server
 *    refusal or a message that can only come from an upload or a local
 *    delete, LEGACY_ON_DISK_MESSAGE), and the 7-day prune retires it.
 *
 * Any other error (a failed upload, a failed local delete, a refusal) says
 * nothing about whether the file was here: an edit that failed to upload
 * and was then deleted is a real deletion and must reach the server.
 *
 * Every path that turns "tracked and missing from disk" into a cloud delete
 * asks this first. Erring here keeps a cloud copy, never loses one.
 */
export function neverMaterialisedLocally(
  record: { localMtimeMs: number; onDisk?: boolean },
  openError?: { error: string; kind?: string } | null,
): boolean {
  if (isAdoptedRecord(record)) return true;
  if (!openError) return false;
  if (openError.kind !== undefined) return NEVER_WRITTEN_KINDS.has(openError.kind);
  return !isServerRefusalMessage(openError.error) && !LEGACY_ON_DISK_MESSAGE.test(openError.error);
}

/**
 * Untagged ledger text that proves the file was on this computer: every
 * upload error the client and engine write starts "Upload" or "Uploaded"
 * (download errors start "Download"), and a failed local delete names the
 * local file it could not remove.
 */
const LEGACY_ON_DISK_MESSAGE = /^(Upload(ed)?\b|Could not remove local file:)/;

/** The ledger row the gate writes when it keeps a cloud copy. */
export const DELETION_NOT_SENT_MESSAGE =
  "Deletion not sent: this file was never fully downloaded to this computer, so its copy on the server was kept";

/** The ledger text recordRemoteRefusal writes ("Delete refused by the server: ..."). */
export function isServerRefusalMessage(message: string): boolean {
  return / refused by the server: /.test(message);
}

/**
 * The confirm-time rule for a held deletion: of exactly the files the user
 * was asked about, the ones to delete now are those still tracked under the
 * same id at the same path, known to have been on this computer, and still missing
 * from disk. The result is always a subset of `held`: a confirm can shrink
 * the set (files came back) but never add to it.
 */
export async function heldStillMissing<T extends { remoteId: string; pathKey: string; relPath: string }>(
  held: readonly T[],
  current: (remoteId: string) => { pathKey: string; localMtimeMs: number; onDisk?: boolean } | undefined,
  openError: (relPath: string) => { error: string; kind?: string } | undefined,
  isAbsent: (relPath: string) => Promise<boolean>,
): Promise<T[]> {
  const out: T[] = [];
  for (const h of held) {
    const now = current(h.remoteId);
    if (!now || now.pathKey !== h.pathKey) continue; // moved or gone since
    if (neverMaterialisedLocally(now, openError(h.relPath))) continue;
    if (await isAbsent(h.relPath)) out.push(h);
  }
  return out;
}

/** Apply a small batch; hold a large one until the user decides. */
export function deletionDecision(deletionCount: number, trackedCount: number): "apply" | "confirm" {
  return exceedsDeletionThreshold(deletionCount, trackedCount) ? "confirm" : "apply";
}

/** Why a batch of deletions was withheld this cycle. */
export type SuppressionReason = "scan-incomplete" | "over-threshold";

/**
 * What to tell the user when deletions were withheld.
 *
 * The cloud-side case asks the user outright (needs-confirmation). The
 * local-side case only ever wrote a console.warn, so someone whose deletions
 * were suppressed - possibly for many cycles in a row, if a drive stays
 * unreadable - was told nothing at all, and the pair still reported itself
 * synced. Silence about work deliberately not done is the same defect as
 * claiming work that did not happen.
 */
export function deletionSuppressedNotice(count: number, reason: SuppressionReason): string {
  const files = `${count.toLocaleString()} file${count === 1 ? "" : "s"}`;
  const because = reason === "scan-incomplete"
    ? "a folder on this device could not be read, so dosya cannot tell a deletion from a folder it simply cannot see"
    : "that is an unusually large share of this folder, which usually means a drive or folder went missing rather than someone deleting things";
  return `${files} were not deleted this time: ${because}. Nothing was removed, and dosya will try again on the next healthy scan.`;
}

export interface LocalRemoveIo {
  /** Move to the OS trash (Electron's shell.trashItem, or a host RPC to it). */
  trash(absPath: string): Promise<void>;
  /**
   * The fallback when the OS trash refuses: move the file into the sync
   * root's own trash folder (SYNC_TRASH_DIR, never synced, never watched).
   * A rename on the same volume, so it is cheap and the bytes stay put.
   */
  quarantine(absPath: string): Promise<void>;
}

/**
 * Remove a local file the engine decided is gone from the server: the OS
 * trash first, so the user can get it back; when that refuses (network
 * volumes, some Linux desktops, a sandbox), the sync root's own trash folder.
 * There is deliberately no permanent unlink anywhere on this path: every
 * delete-local rests on a reading of the server ("this id is gone") that can
 * be wrong in ways the engine cannot see (access withdrawn, a listing that
 * lied), and a wrong reading must cost the user a trip to a trash folder,
 * never their only copy. If neither move works, the error propagates and the
 * caller ledgers it; the file stays where it is. A file that is already gone
 * is not an error - the point was for it to be gone.
 */
export async function removeLocalFile(absPath: string, io: LocalRemoveIo): Promise<"trashed" | "quarantined" | "missing"> {
  try {
    await io.trash(absPath);
    return "trashed";
  } catch (trashErr: any) {
    if (trashErr?.code === "ENOENT") return "missing";
  }
  try {
    await io.quarantine(absPath);
    return "quarantined";
  } catch (err: any) {
    if (err?.code === "ENOENT") return "missing";
    throw err;
  }
}
