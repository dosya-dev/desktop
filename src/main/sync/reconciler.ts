import { FOLDS_CASE } from "./case-collisions";
import { join } from "path";
import { readdir, stat, unlink } from "fs/promises";
import type { Dirent } from "fs";
import { shouldIgnoreEntry } from "./local-watcher";
import { icloudStandInFor, icloudStandInName } from "./ignore-rules";
import { toRelPath, normalizeRel, longPath, pathKey } from "./paths";
import type {
  SyncFileRecord,
  SyncFolderRecord,
  SyncAction,
  SyncConflict,
  RemoteFileInfo,
  RemoteFolderInfo,
  LocalFileStat,
  SyncPair,
} from "./types";
import type { RemoteSnapshot } from "./remote-poller";
import { toListing, type ListedFile, type RemoteListing } from "./remote-store";
import { buildRemoteSide, type RemoteRowSource, type RemoteSide } from "./remote-side";
import {
  exceedsDeletionThreshold, isUnderWithheld, localDeletionLedger, withheldFolders, withheldPaths,
  type SuppressionReason,
} from "./deletion-guard";

/**
 * Told when a plan's deletions are withheld: how many, why, and (from the
 * threshold valve) which actions were taken out, so the engine can ask the
 * user about the cloud-side ones instead of only saying that it held them.
 */
export type OnDeletionsSuppressed = (count: number, reason: SuppressionReason, removed?: SyncAction[]) => void;
import {
  plan,
  remoteContentChanged,
  type BaseView as PlannerBaseView,
  type LocalFile,
  type LocalView as PlannerLocalView,
  type RemoteLookup,
} from "./planner";

function genId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

const MAX_FOLDER_DEPTH = 50;

/**
 * "The bytes on disk are no longer the bytes we last synced", for the ONE
 * caller still left here: reconcileRemoteOnly()'s delete guard (the pull-only
 * path, which has not moved to the planner yet).
 *
 * reconcile() no longer uses this - its copy of the rule now lives in
 * planner.ts, which owns every decision the three-way path makes. Until
 * reconcileRemoteOnly() moves too, these two definitions must be kept in
 * step. A row that was never confirmed on this disk (localMtimeMs === 0) reads
 * as changed here, so a file that may not be the synced one is never deleted.
 */
function isLocallyChanged(stored: SyncFileRecord, localStat: LocalFileStat): boolean {
  return (
    localStat.mtimeMs !== stored.localMtimeMs ||
    localStat.sizeBytes !== stored.localSizeBytes
  );
}

/**
 * Build a map of local files: relative path → stat.
 * Always uses forward slashes in paths regardless of OS.
 * Uses the shared shouldIgnoreEntry() filter so the scanner and watcher
 * have identical ignore semantics.
 */
const STAT_BATCH_SIZE = 50;
const YIELD_INTERVAL = 20; // yield every 20 batches (1000 files) to keep UI responsive

/** Reports scan progress so the two-way path isn't a silent black box. */
export type ScanProgress = (scannedFiles: number, scannedFolders: number) => void;

/**
 * Hard ceiling on a single file. Above this the upload cannot be expressed as
 * a multipart request (R2 caps a multipart upload at 10,000 parts), so the
 * scanner leaves the file out entirely rather than queueing work that must
 * fail. Skipped files are reported back to the caller - they used to vanish
 * from the sync set with no error and no message, so a user could believe a
 * disk image was backed up when it never was.
 */
const MAX_SYNCABLE_BYTES = 100 * 1024 * 1024 * 1024;

/** A crashed download's leftovers: the partial file and its resume sidecar. */
export function isSyncTempFile(name: string): boolean {
  return name.endsWith(".dosya-sync-tmp") || name.endsWith(".dosya-sync-tmp.meta");
}

/**
 * Age past which a temp file found by a scan is a crash leftover, not a
 * download in flight. No download runs for a pair while its scan does (both
 * happen inside one sync run), so this is a margin, not the guard.
 */
const STALE_TEMP_MS = 10 * 60 * 1000;

/**
 * Delete a stale download temp found during a scan walk. This used to be a
 * separate full walk of the tree at every pair start (cleanupTempFiles), a
 * second pass over a tree the first scan walks anyway.
 */
export async function removeStaleSyncTemp(absPath: string, now = Date.now()): Promise<void> {
  const s = await stat(longPath(absPath)).catch(() => null);
  if (!s || !s.isFile() || now - s.mtimeMs < STALE_TEMP_MS) return;
  await unlink(longPath(absPath)).catch(() => {});
}

/** Whether a path is one of these, or lies under one. */
function under(paths: string[]): (relPath: string) => boolean {
  if (paths.length === 0) return () => false;
  const keys = new Set(paths.map(pathKey));
  return (relPath) => {
    let key = pathKey(relPath);
    for (;;) {
      if (keys.has(key)) return true;
      const cut = key.lastIndexOf("/");
      if (cut <= 0) return false;
      key = key.slice(0, cut);
    }
  };
}

async function scanLocal(
  rootPath: string,
  userPatterns?: string[],
  onProgress?: ScanProgress,
  /** Walk only this directory's subtree (absolute path, and its depth below the root). */
  start?: { dir: string; depth: number },
  /** Add to this scan instead of a new one (incremental plans walk several subtrees). */
  into?: LocalScan,
): Promise<LocalScan> {
  // Keyed by pathKey with the display path inside: the planner's own shape,
  // so the reconciler never holds a second copy of the scan.
  const files = into?.files ?? new Map<string, LocalFile>();
  const dirs = into?.dirs ?? new Set<string>();
  const skippedTooLarge: string[] = into?.skippedTooLarge ?? [];
  const skippedOther: string[] = into?.skippedOther ?? [];
  const inIcloud: string[] = into?.inIcloud ?? [];
  let yieldCounter = 0;
  // True if ANY directory failed to read. When set, the reconciler must NOT
  // treat locally-absent files as deletions - they may just be unreadable
  // (drive spun down, permission flip, AV lock), and deleting them from the
  // cloud would be catastrophic data loss for a backup.
  let incomplete = into?.incomplete ?? false;

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > MAX_FOLDER_DEPTH) { incomplete = true; return; }

    let entries;
    try {
      entries = await readdir(longPath(dir), { withFileTypes: true });
    } catch {
      incomplete = true;
      return;
    }

    // Collect file entries for batch stat
    const fileEntries: { fullPath: string; relPath: string }[] = [];

    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isFile() && isSyncTempFile(entry.name)) {
        await removeStaleSyncTemp(fullPath);
        continue;
      }
      const standsFor = entry.isFile() ? icloudStandInFor(entry.name) : null;
      if (standsFor !== null) {
        inIcloud.push(toRelPath(rootPath, join(dir, standsFor)));
        continue;
      }
      const relPath = toRelPath(rootPath, fullPath);
      if (shouldIgnoreEntry(entry.name, entry.isDirectory(), userPatterns, fullPath, false, relPath)) continue;

      if (entry.isDirectory()) {
        dirs.add(relPath);
        // Yield periodically to keep event loop responsive
        if (++yieldCounter % YIELD_INTERVAL === 0) {
          onProgress?.(files.size, dirs.size);
          await new Promise<void>(r => setImmediate(r));
        }
        await walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        fileEntries.push({ fullPath, relPath });
      } else {
        // A symlink, socket or device: left out on purpose, but remembered,
        // so a tracked file that became one is not read as deleted here.
        skippedOther.push(relPath);
      }
    }

    // Stat files in parallel batches instead of one-at-a-time
    for (let i = 0; i < fileEntries.length; i += STAT_BATCH_SIZE) {
      const batch = fileEntries.slice(i, i + STAT_BATCH_SIZE);
      const stats = await Promise.all(
        batch.map(f => stat(longPath(f.fullPath)).catch(() => null)),
      );
      for (let j = 0; j < batch.length; j++) {
        const s = stats[j];
        if (!s) { incomplete = true; continue; }
        if (!s.isFile()) { skippedOther.push(batch[j].relPath); continue; }
        if (s.size > MAX_SYNCABLE_BYTES) {
          skippedTooLarge.push(batch[j].relPath);
          continue;
        }
        files.set(pathKey(batch[j].relPath), {
          relPath: batch[j].relPath,
          sizeBytes: s.size,
          mtimeMs: s.mtimeMs,
          ctimeMs: s.ctimeMs,
        });
      }
      if (++yieldCounter % YIELD_INTERVAL === 0) {
        onProgress?.(files.size, dirs.size);
        await new Promise<void>(r => setImmediate(r));
      }
    }
  }

  await walk(start?.dir ?? rootPath, start?.depth ?? 0);
  onProgress?.(files.size, dirs.size);
  if (into) {
    into.incomplete = incomplete;
    return into;
  }
  return { files, dirs, incomplete, skippedTooLarge, skippedOther, inIcloud };
}

/** Tracked files in the base, by the view's count when it has one. */
function countBase(base: PlannerBaseView): number {
  if (base.count) return base.count();
  let n = 0;
  for (const _record of base.files()) n++;
  return n;
}

/**
 * Three-way diff: compare stored state, remote snapshot, and local filesystem.
 */
export async function reconcile(
  pair: SyncPair,
  /** The remote listing: an in-memory snapshot, or the two-way store. */
  remoteInput: RemoteSnapshot | RemoteListing,
  /** Durable base tree from the sync index, including file/folder iteration. */
  base: PlannerBaseView,
  onScanProgress?: ScanProgress,
  /** Relative paths left out because they exceed MAX_SYNCABLE_BYTES. Reported
   *  so the engine can tell the user, rather than skipping them in silence. */
  onSkippedTooLarge?: (relPaths: string[]) => void,
  /** Remote files left out of this plan because their folder is not in the
   *  snapshot (see remote-paths.ts). The engine records them as retryable
   *  errors; they used to be filed at the sync root instead. */
  onUnknownParent?: (files: RemoteFileInfo[]) => void,
  /** Deletions withheld this cycle by the safety valve. Reported so the user
   *  can be told; this used to be a console.warn and nothing else. */
  onDeletionsSuppressed?: OnDeletionsSuppressed,
  /** Records proven absent on both sides by a complete scan. The engine
   *  removes these through its durable index before paths can be reused. */
  onStaleRecords?: (remoteIds: string[]) => void,
  /** Remote files whose paths collapse to one local path on this filesystem.
   *  They are left out of both views this cycle; the engine records them so
   *  the user can rename one. */
  onCaseCollisions?: (groups: { remoteId: string; relPath: string }[][]) => void,
  /** Whether the walk read everything (two-way remembers it between walks). */
  onScanned?: (scan: { incomplete: boolean }) => void,
  renameCandidates?: RenameCandidates,
): Promise<SyncAction[]> {
  const scan = await scanLocal(pair.localPath, pair.excludedPatterns, onScanProgress);
  onScanned?.({ incomplete: scan.incomplete });
  const remote = toListing(remoteInput, pair.remoteFolderId);
  const side = buildRemoteSide(pair, remote, base);
  const confirmedMissing = renameCandidates ? await renameCandidates(scan.files) : undefined;
  return planFromScan(pair, remote, side, base, scan, null, {
    onSkippedTooLarge, onUnknownParent, onDeletionsSuppressed, onStaleRecords, onCaseCollisions,
  }, undefined, confirmedMissing);
}

/** What a local walk (whole tree, or the paths an incremental plan probes) found. */
interface LocalScan {
  files: Map<string, LocalFile>;
  dirs: Set<string>;
  incomplete: boolean;
  skippedTooLarge: string[];
  /**
   * Paths on disk the walk left out on purpose: symlinks, sockets, devices.
   * Not synced, and not deleted: a tracked file found at one of them (or
   * under one) keeps its server copy.
   */
  skippedOther: string[];
  /**
   * Files and document folders iCloud took off the disk. Neither side is
   * touched for them: they are not deleted, and a copy fetched next to the
   * stand-in would be one too many for iCloud. They are compared once they
   * are back.
   */
  inIcloud: string[];
}

/**
 * An incremental plan's window: the planner sees only these remote files and
 * base rows (and the scan only holds the matching local paths). Everything
 * else in the reconciler stays whole: the remote folder map, base lookups by
 * path or id, collisions and unknown parents, and the tracked count the
 * mass-deletion valve divides by.
 */
interface Restriction {
  lookup: RemoteLookup;
  baseFiles: () => Iterable<SyncFileRecord>;
  remoteFolderIds: Iterable<string>;
  /** The planner's base view over the scope's kept rows. */
  planBase: PlannerBaseView;
  /** The walk's folder sets (built once per walk). */
  shared: WalkShared;
  /** Whether the listing holds this id at all (remote.hasFile), from the kept rows. */
  listed: (remoteId: string) => boolean;
}

/**
 * One window of a windowed full plan (reconcileWindowed): what planFromScan
 * leaves to the end of the whole walk instead of deciding per window.
 */
interface WindowAcc {
  skipped: string[];
  stale: string[];
  incomplete: boolean;
}

interface PlanCallbacks {
  onSkippedTooLarge?: (relPaths: string[]) => void;
  onUnknownParent?: (files: RemoteFileInfo[]) => void;
  onDeletionsSuppressed?: OnDeletionsSuppressed;
  onStaleRecords?: (remoteIds: string[]) => void;
  onCaseCollisions?: (groups: { remoteId: string; relPath: string }[][]) => void;
}

/**
 * Strix pentest 2026-12-01, F07: the server leaves locked folders out of the
 * listing (and names them in `withheld_folder_ids`). Their files are not
 * gone, only not syncable, so nothing under them may be deleted locally, and
 * nothing local under them may be uploaded (the folder is not in the
 * listing, so an upload would recreate it as a second, unlocked folder).
 * Applied before the deletion valve, so withheld files neither delete nor
 * count towards the mass-deletion threshold.
 */
function dropWithheld(
  pair: SyncPair,
  base: PlannerBaseView,
  remote: RemoteListing,
  actions: SyncAction[],
  onDeletionsSuppressed?: OnDeletionsSuppressed,
): SyncAction[] {
  const ids = remote.withheldIds?.() ?? withheldFolders(pair.workspaceId, pair.remoteFolderId);
  const w = withheldPaths(ids, pair.remoteFolderId, base.folders(), pathKey);
  let kept = 0;
  const out = actions.filter((a) => {
    if (a.type !== "delete-local" && a.type !== "upload-new" && a.type !== "create-remote-folder") return true;
    // A stored listing is live: one that finished while this was planned may
    // have brought the file back.
    if (a.type === "delete-local" && remote.hasFile(a.record.remoteId)) return false;
    const rel = a.type === "delete-local" ? a.record.localPath : toRelPath(pair.localPath, a.localPath);
    // By the folder's id as well: a pair that only downloaded before has no
    // folder rows.
    const locked = isUnderWithheld(rel, w, pathKey) || (a.type === "delete-local" && remote.isWithheld?.(a.record.remoteFolderId) === true);
    if (locked && a.type === "delete-local") kept++;
    return !locked;
  });
  if (kept > 0) {
    console.warn(`[sync] Keeping ${kept} local file(s) under folder(s) the server reports as locked - not a deletion.`);
    onDeletionsSuppressed?.(kept, "withheld");
  }
  return out;
}

/** Local deletions in a batch (what the cumulative ledger counts). */
function countLocalDeletes(actions: readonly SyncAction[]): number {
  let n = 0;
  for (const a of actions) if (a.type === "delete-local") n++;
  return n;
}

/**
 * Everything reconcile() does after the walk: folder actions, ONE planner
 * call, translation, stale-record pruning and the deletion valve. The full
 * and the incremental plan both come through here, so they share every
 * safety rule by construction.
 */
function planFromScan(
  pair: SyncPair,
  remote: RemoteListing,
  side: RemoteSide,
  base: PlannerBaseView,
  scan: LocalScan,
  restrict: Restriction | null,
  cb: PlanCallbacks,
  /**
   * Set for a window of a windowed full plan: the skipped list, stale
   * records and the scan's completeness go here, collisions and unknown
   * parents are not reported (the caller reports them once), and no deletion
   * valve runs (the caller runs it once over every window's deletions).
   */
  acc?: WindowAcc,
  /** Base rows proven gone from disk (rename pairing, see RenameCandidates). */
  confirmedMissing?: Set<string>,
): SyncAction[] {
  const { onSkippedTooLarge, onUnknownParent, onDeletionsSuppressed, onStaleRecords, onCaseCollisions } = cb;
  const actions: SyncAction[] = [];
  const { files: localFiles, dirs: localDirs, incomplete: localScanIncomplete, skippedTooLarge, skippedOther, inIcloud } = scan;
  const isInIcloud = under(inIcloud);
  if (acc) {
    acc.skipped.push(...skippedTooLarge);
    if (localScanIncomplete) acc.incomplete = true;
  } else if (skippedTooLarge.length > 0) onSkippedTooLarge?.(skippedTooLarge);
  // A previously synced file whose folder went missing from the snapshot
  // keeps its last known path, so the planner never mistakes it for a remote
  // deletion. Never-seen files wait for their folder. Ignored paths and
  // case collisions are taken out (remote-side.ts), by lookups over the
  // listing rather than maps of it.
  if (!acc && side.unresolved.length > 0) onUnknownParent?.(side.unresolved);
  const { folderPathMap, pathToRemoteFolder, collidedKeys } = side;
  if (!acc && side.collisions.length > 0) onCaseCollisions?.(side.collisions);
  const collidedLocal = (relPath: string): boolean =>
    collidedKeys.has(FOLDS_CASE ? relPath.normalize("NFC").toLowerCase() : relPath.normalize("NFC"));
  const baseFiles = restrict ? restrict.baseFiles : () => base.files();
  const planBase: PlannerBaseView = restrict ? restrict.planBase : base;

  // Folder presence is compared by pathKey too, so "Docs" here and "docs" on
  // the server (or in the base) are one folder on a case-folding disk rather
  // than a second remote folder created beside the first. A windowed walk
  // builds these once, not per window.
  let storedFolderKeys: Set<string>;
  let remoteFolderKeys: Set<string>;
  if (restrict) {
    ({ storedFolderKeys, remoteFolderKeys } = restrict.shared);
  } else {
    storedFolderKeys = new Set<string>();
    for (const record of base.folders()) storedFolderKeys.add(pathKey(record.localPath));
    remoteFolderKeys = new Set([...pathToRemoteFolder.keys()].map(pathKey));
  }
  const localDirKeys = new Set([...localDirs].map(pathKey));

  // ── Folder reconciliation ──────────────────────────────────────

  // New remote folders → create locally
  for (const folderId of restrict ? restrict.remoteFolderIds : remote.folders.keys()) {
    const relPath = folderPathMap.get(folderId);
    if (!relPath) continue;
    if (!localDirKeys.has(pathKey(relPath)) && !isInIcloud(relPath) && base.folderByPath(relPath)?.remoteId !== folderId) {
      actions.push({
        type: "create-local-folder",
        remoteFolderId: folderId,
        localDir: pair.localPath,
        name: relPath,
      });
    }
  }

  // New local folders → create remotely
  for (const relPath of localDirs) {
    if (!remoteFolderKeys.has(pathKey(relPath))) {
      if (!storedFolderKeys.has(pathKey(relPath))) {
        const parts = relPath.split("/");
        const parentRelPath = parts.slice(0, -1).join("/");
        // NOT a placement decision: executeActions ignores this field and
        // calls ensureRemoteFolder(relPath), which walks and creates each
        // level. Do not start trusting it without giving it the same
        // never-fall-back-to-root rule the executors now apply
        // (remote-paths.resolveParentFolderId).
        const parentRemoteId = parentRelPath ? (pathToRemoteFolder.get(parentRelPath) ?? pair.remoteFolderId) : pair.remoteFolderId;
        actions.push({
          type: "create-remote-folder",
          localPath: join(pair.localPath, relPath),
          parentRemoteId: parentRemoteId,
          name: parts[parts.length - 1],
        });
      }
    }
  }

  // ── File reconciliation: ONE call to the pure planner ──────────
  //
  // The case analysis that used to live here (six cases plus a follow-up pass
  // for brand-new local files) now lives in planner.ts, where it is pure and
  // therefore property-testable: 300 randomized histories per run assert that
  // it converges, never destroys unconfirmed local bytes, and respects mode
  // safety. Moving it there is also what found the case the analysis was
  // MISSING - a file present on both sides with no shared history, which used
  // to produce no action at all and leave the two copies different forever.
  //
  // What stays here is translation: the planner speaks in relative paths and
  // ids, while the executors still want absolute paths and record objects.

  // Every planner view is keyed by pathKey (NFC, case-folded where the disk
  // folds case), the same key the index and the planner's base lookups use;
  // each entry keeps its display path. Keying the local and remote views by
  // NFC alone while the planner folded base keys made a case-only local
  // rename on macOS/Windows read as "deleted here": a delete-remote of the
  // very file that had only been renamed.
  // Colliding names are left out of the local view as well as the remote one.
  for (const key of collidedKeys) localFiles.delete(key);
  const plannerLocal: PlannerLocalView = {
    files: localFiles,
    folders: new Set([...localDirs].map(pathKey)),
  };
  /** The scan's stat for a path, whatever spelling the plan used for it. */
  const localStatFor = (relPath: string): LocalFileStat | undefined => {
    const hit = localFiles.get(pathKey(relPath));
    return hit ? { sizeBytes: hit.sizeBytes, mtimeMs: hit.mtimeMs, isDirectory: false } : undefined;
  };

  if (!localScanIncomplete && (onStaleRecords || acc)) {
    // By pathKey, like the planner views: a case-only rename is still here.
    const skipped = new Set([...skippedTooLarge, ...skippedOther].map(pathKey));
    const listed = restrict ? restrict.listed : (id: string) => remote.hasFile(id);
    const stale: string[] = [];
    for (const record of baseFiles()) {
      const key = normalizeRel(record.localPath);
      if (collidedLocal(key)) continue;
      if (!listed(record.remoteId) && !localFiles.has(pathKey(key)) && !skipped.has(pathKey(key)) && !isInIcloud(key)) {
        stale.push(record.remoteId);
      }
    }
    if (acc) acc.stale.push(...stale);
    else if (stale.length > 0) onStaleRecords?.(stale);
  }

  const planned = plan({
    local: plannerLocal,
    remote: restrict ? restrict.lookup : side.lookup,
    base: planBase,
    // Same default as every other reader (config.ts backfills old pairs).
    conflictStrategy: pair.conflictStrategy || "keep-both",
    clockSkewS: planBase.clockSkewS?.() ?? 0,
    localScanIncomplete,
    keyOf: pathKey,
    confirmedMissing,
    // The whole listing, for a rename whose old row is outside this window.
    remoteById: (id) => side.lookup.fileById(id),
  });
  // A tracked file the walk saw but left out (over the size limit, now a
  // symlink or other special file, or under one) is not deleted here: it
  // only looks absent to the planner. Deleting the server copy for it took
  // the file away from everyone else in the folder.
  const isUnseen = under([...skippedTooLarge, ...skippedOther]);
  const ops = planned.filter((op) => {
    if (op.kind === "delete-remote" && isUnseen(op.relPath)) return false;
    if (inIcloud.length === 0) return true;
    if (op.kind !== "delete-remote" && op.kind !== "download-new") return true;
    const tracked = op.kind === "download-new" ? base.fileById(op.remoteId)?.localPath : undefined;
    return !isInIcloud(op.relPath) && !(tracked && isInIcloud(tracked));
  });

  const abs = (relPath: string): string => join(pair.localPath, relPath);
  const raiseConflict = (
    relPath: string,
    remoteId: string,
    remoteName: string,
    localMtimeMs: number,
    localSizeBytes: number,
    remoteUpdatedAt: number,
    remoteSizeBytes: number,
  ): void => {
    actions.push({
      type: "conflict",
      conflict: {
        id: genId(),
        pairId: pair.id,
        localPath: abs(relPath),
        remoteName,
        remoteId,
        localMtimeMs,
        remoteUpdatedAt,
        localSizeBytes,
        remoteSizeBytes,
        detectedAt: Date.now(),
      },
    });
  };

  for (const op of ops) {
    switch (op.kind) {
      // Folder work is handled above, where parent ids are resolved.
      case "create-remote-folder":
      case "create-local-folder":
        break;

      // Two-way (audit F21): same size, new date. An upload-update that
      // hashes first and goes up only when the bytes differ. (The push path
      // has an executor of its own for this op and never reaches here.)
      case "check-content": {
        const stat = localStatFor(op.relPath);
        if (!stat) break;
        const record = base.fileById(op.baseRemoteId);
        if (!record) break;
        actions.push({ type: "upload-update", localPath: abs(op.relPath), existingRecord: record, stat, checkContent: true });
        break;
      }

      case "download-new": {
        const info = remote.getFile(op.remoteId);
        if (!info) break;
        // The planner only ever sees files whose path resolved (or a placed
        // base path), so op.relPath is authoritative - no root fallback here.
        const dir = op.relPath.includes("/") ? op.relPath.slice(0, op.relPath.lastIndexOf("/")) : "";
        actions.push({
          type: "download-new",
          remoteFile: info,
          localDir: dir ? join(pair.localPath, dir) : pair.localPath,
        });
        break;
      }

      case "download-update": {
        const info = remote.getFile(op.remoteId);
        const record = base.fileById(op.remoteId);
        if (!info) break;
        if (!record) {
          // Both sides hold this path with no shared history, and the server
          // copy is the newer one. The legacy action shape cannot express
          // "adopt this" (it needs a base record), so rather than guess, tell
          // the user. Nothing is written on either side.
          raiseConflict(op.relPath, op.remoteId, info.name, op.sizeBytes, op.sizeBytes, info.updated_at, info.size_bytes);
          break;
        }
        // The scan's view of the local file is what the plan weighed. The
        // executor refuses the rename only if the file changed after it.
        const scanned = localStatFor(op.relPath);
        actions.push({
          type: "download-update", remoteFile: info, localPath: abs(op.relPath), existingRecord: record,
          ...(scanned ? { expectedLocal: { sizeBytes: scanned.sizeBytes, mtimeMs: scanned.mtimeMs } } : {}),
        });
        break;
      }

      case "upload-new": {
        const stat = localStatFor(op.relPath);
        if (!stat) break;
        const parts = op.relPath.split("/");
        const dirPath = parts.slice(0, -1).join("/");
        // Same caveat as create-remote-folder above: uploadLocalFile resolves
        // the parent itself through the index and DEFERS an unknown one, so
        // this field is never read. It is left only because the action shape
        // is shared with the legacy executor path.
        const remoteFolderId = dirPath
          ? (pathToRemoteFolder.get(dirPath) ?? pair.remoteFolderId)
          : pair.remoteFolderId;
        actions.push({
          type: "upload-new",
          localPath: abs(op.relPath),
          remoteFolderId,
          stat,
          fileName: parts[parts.length - 1],
        });
        break;
      }

      case "upload-update": {
        const stat = localStatFor(op.relPath);
        if (!stat) break;
        const record = base.fileById(op.baseRemoteId);
        if (!record) {
          // Same no-shared-history case as above, local side newer. Uploading
          // "new" here would create a duplicate name in the same folder, so
          // surface it instead.
          const info = remote.getFile(op.baseRemoteId);
          raiseConflict(
            op.relPath, op.baseRemoteId, info?.name ?? op.relPath,
            stat.mtimeMs, stat.sizeBytes,
            info?.updated_at ?? 0, info?.size_bytes ?? 0,
          );
          break;
        }
        actions.push({ type: "upload-update", localPath: abs(op.relPath), existingRecord: record, stat });
        break;
      }

      case "delete-local": {
        const record = base.fileById(op.baseRemoteId);
        if (!record) break;
        // Still on the server, only moved into a path this pair ignores
        // (renamed to "x.dosya-upload", moved under ".git/" or an excluded
        // folder). Not a deletion: anyone with write access could otherwise
        // remove the file from every synced computer with one rename. The
        // local copy stays; it is no longer synced.
        if (side.isIgnoredFile(op.baseRemoteId)) {
          console.warn(`[sync] Keeping ${op.relPath}: it was renamed or moved on the server into a path this pair ignores.`);
          break;
        }
        actions.push({ type: "delete-local", localPath: abs(op.relPath), record });
        break;
      }

      case "delete-remote": {
        const record = base.fileById(op.remoteId);
        if (!record) break;
        actions.push({ type: "delete-remote", remoteId: op.remoteId, record });
        break;
      }

      case "move-local": {
        const info = remote.getFile(op.remoteId);
        const record = base.fileById(op.remoteId);
        if (!info || !record) break;
        actions.push({
          type: "move-local",
          oldLocalPath: abs(op.fromRelPath),
          newLocalPath: abs(op.toRelPath),
          remoteFile: info,
          record,
        });
        break;
      }

      case "move-remote": {
        // A case-only rename (planner case 5), or a file the rename pairing
        // found at a new path (audit F2/F20).
        const record = base.fileById(op.remoteId);
        if (!record) break;
        actions.push({ type: "move-remote", oldLocalPath: abs(op.fromRelPath), newLocalPath: abs(op.toRelPath), record });
        break;
      }

      case "conflict":
        raiseConflict(
          op.relPath, op.remoteId, op.remoteName,
          op.localMtimeMs, op.localSizeBytes,
          op.remoteUpdatedAt, op.remoteSizeBytes,
        );
        break;
    }
  }


  if (acc) return actions;
  return guardPlannedDeletions(pair, base, dropWithheld(pair, base, remote, actions, onDeletionsSuppressed), localScanIncomplete, onDeletionsSuppressed);
}

/**
 * The deletion valve over one finished plan (reconcile, and every incremental
 * plan through planFromScan). Returns the actions with every deletion removed
 * when the scan was incomplete or the share is implausible.
 */
function guardPlannedDeletions(
  pair: SyncPair,
  base: PlannerBaseView,
  actions: SyncAction[],
  localScanIncomplete: boolean,
  onDeletionsSuppressed?: OnDeletionsSuppressed,
): SyncAction[] {
  // ── Deletion safety valve ──────────────────────────────────────────
  // Deleting user data (local files or cloud files) is the one irreversible
  // thing this engine does. Guard it: if the local scan failed to read some
  // directories, or if the number of deletions is an implausibly large share
  // of tracked files (symptom of a transient partial scan or an incomplete
  // remote snapshot), suppress ALL deletions this cycle. They will be applied
  // on a later, healthy pass. Mirrors the pull-path guard in the engine.
  const deleteCount = actions.reduce(
    (n, a) => n + (a.type === "delete-local" || a.type === "delete-remote" ? 1 : 0),
    0,
  );
  if (deleteCount > 0) {
    const storedCount = countBase(base);
    // Cumulative: what this pair already deleted locally inside the window
    // counts too, so sub-threshold cycles cannot add up to an empty tree (F21).
    const recent = countLocalDeletes(actions) > 0 ? localDeletionLedger.recent(pair.id) : 0;
    const massDelete = exceedsDeletionThreshold(deleteCount, storedCount, recent);
    if (localScanIncomplete || massDelete) {
      const reason = localScanIncomplete
        ? "local scan was incomplete (a directory could not be read)"
        : `${deleteCount}/${storedCount} deletions exceeds the safety threshold`;
      console.warn(`[sync] Suppressing ${deleteCount} deletion(s) this cycle - ${reason}. Will retry when healthy.`);
      const removed = actions.filter((a) => a.type === "delete-local" || a.type === "delete-remote");
      onDeletionsSuppressed?.(deleteCount, localScanIncomplete ? "scan-incomplete" : "over-threshold", removed);
      return actions.filter((a) => a.type !== "delete-local" && a.type !== "delete-remote");
    }
  }

  return actions;
}

// ── Incremental planning (two-way) ──────────────────────────────────

/**
 * What changed since the last plan, for reconcileIncremental. Paths are
 * relative (forward slashes); any spelling of a path will do, since every
 * lookup goes by pathKey and the disk is asked for the real spelling.
 */
export interface IncrementalScope {
  /**
   * Two-way rename detection (audit F2/F20): given the scan's files, attach a
   * content hash to the untracked ones that may be a tracked file at a new
   * path, and return the base rows proven gone from disk, by remote id (the
   * planner's confirmedMissing). Absent: no pairing, a move is a delete and
   * an upload, as before.
   */
  renameCandidates?: RenameCandidates;
  /** Paths the watcher reported (files, or folders without a subtree walk). */
  paths: Iterable<string>;
  /** Folders whose whole subtree is in scope (addDir / unlinkDir). */
  trees: Iterable<string>;
  /** Listed remote files that changed (new, edited, moved or gone). */
  remoteFileIds: Iterable<string>;
  /** Listed remote folders whose path changed, with the path they had. */
  remoteFolders: Iterable<{ remoteId: string; oldPath: string | null }>;
  /** Every base row at a key (the index allows more than one). */
  baseAtKey(key: string): SyncFileRecord[];
  /** Base rows strictly under a folder. */
  baseUnder(dirRelPath: string): SyncFileRecord[];
  /** Base folder rows strictly under a folder. */
  baseFoldersUnder(dirRelPath: string): string[];
  /**
   * The last full walk could not read everything. Deletions stay suppressed
   * until a full walk is clean, exactly as that walk itself suppressed them.
   */
  assumeIncomplete?: boolean;
  /** Optional batched baseAtKey: every base row at any of these keys, one query. */
  baseAtKeys?(keys: readonly string[]): SyncFileRecord[];
  /** Optional batched base.fileById: the base rows of these ids, one query. */
  baseByIds?(ids: readonly string[]): SyncFileRecord[];
}

/**
 * The rows one scope (an incremental plan, or one window of a full walk) has
 * read, so every later read of the same row is a map hit instead of a query.
 *
 * Range reads (a subtree's base rows, a subtree's listed files) are kept
 * whole and mark their prefix as covered, so a key under a covered subtree
 * with no row is known to be empty. Anything else is fetched in rounds, one
 * batched query per round (fetchKeys / fetchIds), and remembered, missing
 * ids included. Per key, rows keep the order the single-row reads return
 * (base newest first, listing by rowid), because "last listed wins" and
 * "newest synced wins" read that order.
 */
class ScopeRows {
  private baseByKey = new Map<string, SyncFileRecord[]>();
  private baseById = new Map<string, SyncFileRecord | null>();
  private remoteByKey = new Map<string, ListedFile[]>();
  private remoteById = new Map<string, ListedFile | null>();
  private baseCovered = new Set<string>();
  private remoteCovered = new Set<string>();
  // Declared explicitly: `node --test` strips types without transforming.
  private base: PlannerBaseView;
  private remote: RemoteListing;
  private scope: IncrementalScope;

  constructor(base: PlannerBaseView, remote: RemoteListing, scope: IncrementalScope) {
    this.base = base;
    this.remote = remote;
    this.scope = scope;
  }

  private static covered(set: Set<string>, key: string): boolean {
    if (set.size === 0) return false;
    for (let i = key.lastIndexOf("/"); i > 0; i = key.lastIndexOf("/", i - 1)) {
      if (set.has(key.slice(0, i))) return true;
    }
    return false;
  }

  /** Keep a base row by id and in its key's list (once); returns its key. */
  private putBase(r: SyncFileRecord): string {
    this.baseById.set(r.remoteId, r);
    const key = pathKey(r.localPath);
    const list = this.baseByKey.get(key);
    if (!list) this.baseByKey.set(key, [r]);
    else if (!list.some((x) => x.remoteId === r.remoteId)) list.push(r);
    return key;
  }

  /** Keep a listed row by id and in its key's list (once). */
  private putRemote(f: ListedFile): void {
    this.remoteById.set(f.id, f);
    if (f.relPath === null) return;
    const key = pathKey(f.relPath);
    const list = this.remoteByKey.get(key);
    if (!list) this.remoteByKey.set(key, [f]);
    else if (!list.some((x) => x.id === f.id)) list.push(f);
  }

  /** Newest synced first, the order listFilesAtPath (and fileByPath) use. */
  private static byRecency(a: SyncFileRecord, b: SyncFileRecord): number {
    if (a.syncedAt !== b.syncedAt) return b.syncedAt - a.syncedAt;
    return a.remoteId < b.remoteId ? 1 : a.remoteId > b.remoteId ? -1 : 0;
  }

  /** Base rows under a folder: read once, kept, and the prefix marked covered. */
  baseUnder(dirRel: string): SyncFileRecord[] {
    const rows = this.scope.baseUnder(dirRel);
    const dirKey = pathKey(dirRel);
    const touched = new Set<string>();
    for (const r of rows) touched.add(this.putBase(r));
    for (const key of touched) {
      const list = this.baseByKey.get(key)!;
      if (list.length > 1) list.sort(ScopeRows.byRecency);
    }
    this.baseCovered.add(dirKey);
    return rows;
  }

  /** Listed files under a folder key: read once, kept, prefix marked covered. */
  remoteUnder(dirKey: string): ListedFile[] {
    const rows = this.remote.filesUnderKey(dirKey);
    // In index order (by key, then rowid), so each key's list is already in
    // filesAtKey's order. A key read earlier keeps its list.
    // A key already read by fetchKeys arrives here in the same order, so its
    // list is unchanged (putRemote adds each id once).
    for (const f of rows) this.putRemote(f);
    this.remoteCovered.add(dirKey);
    return rows;
  }

  private knowsBaseKey(key: string): boolean {
    return this.baseByKey.has(key) || ScopeRows.covered(this.baseCovered, key);
  }
  private knowsRemoteKey(key: string): boolean {
    return this.remoteByKey.has(key) || ScopeRows.covered(this.remoteCovered, key);
  }

  /** One round's key reads: what is not known yet, in one query per side. */
  fetchKeys(keys: readonly string[]): void {
    const baseMiss = keys.filter((k) => !this.knowsBaseKey(k));
    if (baseMiss.length > 0) {
      const rows = this.scope.baseAtKeys
        ? this.scope.baseAtKeys(baseMiss)
        : baseMiss.flatMap((k) => this.scope.baseAtKey(k));
      for (const k of baseMiss) if (!this.baseByKey.has(k)) this.baseByKey.set(k, []);
      for (const r of rows) this.putBase(r);
      for (const k of baseMiss) {
        const list = this.baseByKey.get(k)!;
        if (list.length > 1) list.sort(ScopeRows.byRecency);
      }
    }
    const remoteMiss = keys.filter((k) => !this.knowsRemoteKey(k));
    if (remoteMiss.length > 0) {
      const rows = this.remote.filesAtKeys
        ? this.remote.filesAtKeys(remoteMiss)
        : remoteMiss.flatMap((k) => this.remote.filesAtKey(k));
      for (const k of remoteMiss) if (!this.remoteByKey.has(k)) this.remoteByKey.set(k, []);
      for (const f of rows) this.putRemote(f);
    }
  }

  /** One round's id reads: what is not known yet, in one query per side. */
  fetchIds(ids: readonly string[]): void {
    const baseMiss = ids.filter((id) => !this.baseById.has(id));
    if (baseMiss.length > 0) {
      const rows = this.scope.baseByIds
        ? this.scope.baseByIds(baseMiss)
        : baseMiss.map((id) => this.base.fileById(id)).filter((r): r is SyncFileRecord => r !== undefined);
      for (const id of baseMiss) this.baseById.set(id, null);
      for (const r of rows) this.baseById.set(r.remoteId, r);
    }
    const remoteMiss = ids.filter((id) => !this.remoteById.has(id));
    if (remoteMiss.length > 0) {
      const rows = this.remote.listedByIds
        ? this.remote.listedByIds(remoteMiss)
        : remoteMiss.map((id) => this.remote.getListed(id)).filter((f): f is ListedFile => f !== undefined);
      for (const id of remoteMiss) this.remoteById.set(id, null);
      for (const f of rows) this.remoteById.set(f.id, f);
    }
  }

  baseAtKey(key: string): SyncFileRecord[] {
    if (!this.knowsBaseKey(key)) this.fetchKeys([key]);
    return this.baseByKey.get(key) ?? [];
  }

  baseFileById(id: string): SyncFileRecord | undefined {
    if (!this.baseById.has(id)) this.fetchIds([id]);
    return this.baseById.get(id) ?? undefined;
  }

  /** The planner's base view for this scope: reads from the kept rows first. */
  planBase(base: PlannerBaseView, files: () => Iterable<SyncFileRecord>): PlannerBaseView {
    return {
      ...base,
      files,
      count: () => countBase(base),
      fileById: (id) => this.baseFileById(id),
      fileByPath: (key) => this.baseAtKey(key)[0],
    };
  }

  /** The listing reads the remote view makes, answered from the kept rows. */
  remoteSource(): RemoteRowSource {
    const self = this;
    return {
      getListed(id) {
        if (!self.remoteById.has(id)) self.fetchIds([id]);
        return self.remoteById.get(id) ?? undefined;
      },
      pathFor(id) {
        const f = this.getListed(id);
        return f ? { relPath: f.relPath } : undefined;
      },
      filesAtKey(key) {
        if (!self.knowsRemoteKey(key)) self.fetchKeys([key]);
        return self.remoteByKey.get(key) ?? [];
      },
      iterFiles: () => self.remote.iterFiles(),
    };
  }
}

/**
 * What every window of one walk would otherwise rebuild from the folder
 * lists (O(folders) each): built once per walk by reconcileWindowed, or per
 * call for a single incremental plan.
 */
interface WalkShared {
  /** Listed folder paths with their keys, sorted by key (prefix ranges by binary search). */
  remoteFoldersByKey: { key: string; relPath: string }[];
  /** Listed folder ids per key, with their listing order. */
  folderIdsByKey: Map<string, { id: string; ord: number }[]>;
  /** Keys of the base's folders. */
  storedFolderKeys: Set<string>;
  /** Keys of the listed folders. */
  remoteFolderKeys: Set<string>;
}

function walkShared(side: RemoteSide, base: PlannerBaseView): WalkShared {
  const remoteFoldersByKey: { key: string; relPath: string }[] = [];
  const folderIdsByKey = new Map<string, { id: string; ord: number }[]>();
  let ord = 0;
  for (const [id, relPath] of side.folderPathMap) {
    const key = pathKey(relPath);
    remoteFoldersByKey.push({ key, relPath });
    const list = folderIdsByKey.get(key);
    if (list) list.push({ id, ord }); else folderIdsByKey.set(key, [{ id, ord }]);
    ord++;
  }
  remoteFoldersByKey.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const storedFolderKeys = new Set<string>();
  for (const record of base.folders()) storedFolderKeys.add(pathKey(record.localPath));
  const remoteFolderKeys = new Set<string>();
  for (const relPath of side.pathToRemoteFolder.keys()) remoteFolderKeys.add(pathKey(relPath));
  return { remoteFoldersByKey, folderIdsByKey, storedFolderKeys, remoteFolderKeys };
}

/** Index of the first element whose key is >= `key`. */
function lowerBoundKey(sorted: readonly { key: string }[], key: string): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid].key < key) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

type Probe =
  | { kind: "file"; relPath: string; sizeBytes: number; mtimeMs: number; ctimeMs?: number }
  | { kind: "dir"; relPath: string; abs: string; depth: number }
  | { kind: "too-large"; relPath: string }
  /** On disk, but not a regular file or folder (a symlink, socket, device). */
  | { kind: "not-regular"; relPath: string }
  /** Taken off the disk by iCloud, itself or the document folder it is in (relPath). */
  | { kind: "in-icloud"; relPath: string }
  | { kind: "absent" }
  | { kind: "unreadable" };

/**
 * Answers "what would the full walk have found at this path?" for single
 * paths, with the walk's own rules: a path is found only through a chain of
 * directory entries the walk would descend (not ignored, real directories,
 * within the depth cap), its spelling is the one the directory lists, and the
 * leaf is filtered and stat-ed exactly as the walk does. Listings are cached
 * for one plan.
 */
class LocalProbe {
  private listings = new Map<string, Promise<{ byKey: Map<string, Dirent> } | { error: string }>>();
  constructor(private readonly root: string, private readonly patterns: string[] | undefined) {}

  private list(dir: string) {
    let p = this.listings.get(dir);
    if (!p) {
      p = readdir(longPath(dir), { withFileTypes: true }).then(
        (entries) => {
          const byKey = new Map<string, Dirent>();
          for (const e of entries) byKey.set(pathKey(e.name), e); // last wins, as the walk's map does
          return { byKey };
        },
        (err: NodeJS.ErrnoException) => ({ error: err.code ?? "EIO" }),
      );
      this.listings.set(dir, p);
    }
    return p;
  }

  async probe(relPath: string): Promise<Probe> {
    const segments = relPath.split("/").filter(Boolean);
    if (segments.length === 0) return { kind: "absent" };
    let dirAbs = this.root;
    let depth = 0;
    for (let i = 0; i < segments.length; i++) {
      if (depth > MAX_FOLDER_DEPTH) return { kind: "unreadable" };
      const listing = await this.list(dirAbs);
      // Any directory on the chain that cannot be listed, the root included,
      // is unreadable, never absent. Each one below the root was just listed
      // as a directory by its parent, so ENOENT there is a race, and ENOENT
      // on the root itself is an unmounted volume or a trashed folder: in
      // neither case is the file proven gone, and "absent" here plans a
      // server delete (the full walk marks the same failure incomplete).
      if ("error" in listing) return { kind: "unreadable" };
      const entry = listing.byKey.get(pathKey(segments[i]));
      if (!entry) {
        const standIn = listing.byKey.get(pathKey(icloudStandInName(segments[i])));
        return standIn?.isFile() ? { kind: "in-icloud", relPath: segments.slice(0, i + 1).join("/") } : { kind: "absent" };
      }
      const full = join(dirAbs, entry.name);
      if (entry.isFile() && isSyncTempFile(entry.name)) return { kind: "absent" };
      const display = toRelPath(this.root, full);
      if (shouldIgnoreEntry(entry.name, entry.isDirectory(), this.patterns, full, false, display)) return { kind: "absent" };
      if (i < segments.length - 1) {
        if (!entry.isDirectory()) return entry.isFile() ? { kind: "absent" } : { kind: "not-regular", relPath: display };
        dirAbs = full;
        depth++;
        continue;
      }
      if (entry.isDirectory()) return { kind: "dir", relPath: display, abs: full, depth: depth + 1 };
      if (!entry.isFile()) return { kind: "not-regular", relPath: display };
      const s = await stat(longPath(full)).catch(() => null);
      if (!s) return { kind: "unreadable" };
      if (!s.isFile()) return { kind: "not-regular", relPath: display };
      if (s.size > MAX_SYNCABLE_BYTES) return { kind: "too-large", relPath: display };
      return { kind: "file", relPath: display, sizeBytes: s.size, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs };
    }
    return { kind: "absent" };
  }
}

function ancestorsOf(relPath: string): string[] {
  const out: string[] = [];
  let cut = relPath.lastIndexOf("/");
  while (cut > 0) {
    relPath = relPath.slice(0, cut);
    out.push(relPath);
    cut = relPath.lastIndexOf("/");
  }
  return out;
}

/**
 * Plan only what changed: the watcher's paths and the remote store's changes,
 * widened to everything a decision about them reads, then run through the
 * SAME planFromScan as a full reconcile with the views restricted to that set.
 *
 * Why the restricted plan equals the full one: a planner decision for a file
 * reads its remote entry, its base rows, the local entry at its key(s), the
 * remote entry at its base key, and folder presence. The scope below is
 * closed under exactly those reads (a key pulls in every base and remote id
 * there, an id pulls in its base and remote keys), so every decision inside
 * it sees the same inputs as in a full plan. Outside it nothing changed since
 * the last plan that completed, so the full plan has nothing to do there.
 * reconciler-incremental.test.ts checks this on randomized histories.
 *
 * What stays global: collisions and unknown parents (reported whole every
 * cycle, as before), the remote folder map, and the tracked count the
 * mass-deletion valve divides by.
 */
export async function reconcileIncremental(
  pair: SyncPair,
  remoteInput: RemoteSnapshot | RemoteListing,
  base: PlannerBaseView,
  scope: IncrementalScope,
  onSkippedTooLarge?: (relPaths: string[]) => void,
  onUnknownParent?: (files: RemoteFileInfo[]) => void,
  onDeletionsSuppressed?: OnDeletionsSuppressed,
  onStaleRecords?: (remoteIds: string[]) => void,
  onCaseCollisions?: (groups: { remoteId: string; relPath: string }[][]) => void,
): Promise<SyncAction[]> {
  const remote = toListing(remoteInput, pair.remoteFolderId);
  const side = buildRemoteSide(pair, remote, base);
  const { scan, restriction } = await scopeScan(pair, remote, side, base, scope);
  const confirmedMissing = scope.renameCandidates ? await scope.renameCandidates(scan.files) : undefined;
  return planFromScan(pair, remote, side, base, scan, restriction, {
    onSkippedTooLarge, onUnknownParent, onDeletionsSuppressed, onStaleRecords, onCaseCollisions,
  }, undefined, confirmedMissing);
}

/**
 * reconcileIncremental's scope, made concrete: the closure of the seeds
 * under every read a decision makes, what the disk holds at each of its
 * keys, and the views restricted to it.
 */
async function scopeScan(
  pair: SyncPair,
  remote: RemoteListing,
  side: RemoteSide,
  base: PlannerBaseView,
  scope: IncrementalScope,
  sharedIn?: WalkShared,
): Promise<{ scan: LocalScan; restriction: Restriction }> {
  const shared = sharedIn ?? walkShared(side, base);
  const rows = new ScopeRows(base, remote, scope);
  const source = rows.remoteSource();
  const view = side.lookupOver(source);
  const probe = new LocalProbe(pair.localPath, pair.excludedPatterns);
  const scan: LocalScan = { files: new Map(), dirs: new Set(), incomplete: scope.assumeIncomplete === true, skippedTooLarge: [], skippedOther: [], inIcloud: [] };

  // ── 1. seeds ──
  const keys = new Map<string, string>(); // key -> a spelling to probe
  const ids = new Set<string>();
  const folderCandidates = new Map<string, string>(); // key -> spelling
  const keyQueue: string[] = [];
  const idQueue: string[] = [];
  const addPath = (relPath: string): void => {
    const key = pathKey(relPath);
    if (keys.has(key)) return;
    keys.set(key, relPath);
    keyQueue.push(key);
  };
  const addId = (id: string): void => {
    if (ids.has(id)) return;
    ids.add(id);
    idQueue.push(id);
  };
  const addFolder = (relPath: string): void => {
    const key = pathKey(relPath);
    if (!folderCandidates.has(key)) folderCandidates.set(key, relPath);
  };

  for (const p of scope.paths) {
    const rel = normalizeRel(p);
    addPath(rel);
    addFolder(rel); // it may be (or have been) a folder
  }

  // Subtrees: what is on disk under them now, and what the base and the
  // listing had under them. A tree inside another tree is already covered.
  const treeKeys = [...new Set([...scope.trees].map((t) => normalizeRel(t)))]
    .map((dir) => ({ dir, key: pathKey(dir) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const trees: { dir: string; key: string }[] = [];
  for (const t of treeKeys) {
    const last = trees[trees.length - 1];
    if (last && t.key.startsWith(`${last.key}/`)) continue;
    trees.push(t);
  }
  const folderList = shared.remoteFoldersByKey;
  for (const { dir, key } of trees) {
    addFolder(dir);
    addPath(dir);
    for (const a of ancestorsOf(dir)) addFolder(a);
    for (const r of rows.baseUnder(dir)) addPath(r.localPath);
    for (const f of scope.baseFoldersUnder(dir)) addFolder(f);
    for (const f of rows.remoteUnder(key)) addId(f.id);
    // Listed folders under the tree: a key range of the sorted list.
    const prefix = `${key}/`;
    for (let i = lowerBoundKey(folderList, prefix); i < folderList.length && folderList[i].key.startsWith(prefix); i++) {
      addFolder(folderList[i].relPath);
    }
    const found = await probe.probe(dir);
    if (found.kind === "dir") {
      await scanLocal(pair.localPath, pair.excludedPatterns, undefined, { dir: found.abs, depth: found.depth }, scan);
    } else if (found.kind === "unreadable") {
      scan.incomplete = true;
    }
  }
  for (const f of scan.files.values()) addPath(f.relPath);
  for (const d of scan.dirs) addFolder(d);

  for (const id of scope.remoteFileIds) addId(id);
  for (const { remoteId, oldPath } of scope.remoteFolders) {
    const now = side.folderPathMap.get(remoteId);
    for (const dir of [oldPath, now]) {
      if (!dir) continue;
      addFolder(dir);
      for (const r of rows.baseUnder(dir)) addPath(r.localPath);
      for (const f of rows.remoteUnder(pathKey(dir))) addId(f.id);
    }
  }

  // ── 2. closure: every id at a key, every key of an id ──
  // In rounds: what a round needs that the subtree reads did not bring is
  // fetched in one batched query per side, then the round is answered from
  // the kept rows. A window's own subtrees are almost always all it needs.
  while (keyQueue.length > 0 || idQueue.length > 0) {
    const roundKeys = keyQueue.splice(0);
    rows.fetchKeys(roundKeys);
    for (const key of roundKeys) {
      for (const r of rows.baseAtKey(key)) addId(r.remoteId);
      const r = view.fileByPath(key);
      if (r) addId(r.remoteId);
    }
    const roundIds = idQueue.splice(0);
    rows.fetchIds(roundIds);
    for (const id of roundIds) {
      const stored = rows.baseFileById(id);
      if (stored) addPath(stored.localPath);
      const r = view.fileById(id);
      if (r) addPath(r.relPath);
    }
  }

  // ── 3. what the disk holds at every key ──
  for (const [key, relPath] of keys) {
    if (scan.files.has(key)) continue; // found by a subtree walk
    for (const a of ancestorsOf(relPath)) addFolder(a);
    const found = await probe.probe(relPath);
    switch (found.kind) {
      case "file":
        scan.files.set(key, { relPath: found.relPath, sizeBytes: found.sizeBytes, mtimeMs: found.mtimeMs, ctimeMs: found.ctimeMs });
        break;
      case "dir":
        addFolder(found.relPath);
        break;
      case "too-large":
        scan.skippedTooLarge.push(found.relPath);
        break;
      case "not-regular":
        scan.skippedOther.push(found.relPath);
        break;
      case "in-icloud":
        scan.inIcloud.push(found.relPath);
        break;
      case "unreadable":
        scan.incomplete = true;
        break;
    }
  }
  for (const relPath of folderCandidates.values()) {
    const found = await probe.probe(relPath);
    if (found.kind === "dir") scan.dirs.add(found.relPath);
    else if (found.kind === "unreadable") scan.incomplete = true;
  }

  // ── 4. the restricted views, answered from the kept rows ──
  // Listed folders at a candidate key, in listing order (the order the
  // whole-map loop produced), without walking every folder per scope.
  const folderHits: { id: string; ord: number }[] = [];
  for (const key of folderCandidates.keys()) {
    const hits = shared.folderIdsByKey.get(key);
    if (hits) folderHits.push(...hits);
  }
  folderHits.sort((a, b) => a.ord - b.ord);
  const remoteFolderIds = folderHits.map((h) => h.id);
  const lookup: RemoteLookup = {
    fileById: (id) => (ids.has(id) ? view.fileById(id) : undefined),
    hasFile: (id) => ids.has(id) && (view.hasFile ? view.hasFile(id) : view.fileById(id) !== undefined),
    fileByPath: (key) => (keys.has(key) ? view.fileByPath(key) : undefined),
    folderByPath: (key) => view.folderByPath(key),
    *files() {
      for (const id of ids) {
        const f = view.fileById(id);
        if (f) yield f;
      }
    },
    *folders() {
      for (const key of folderCandidates.keys()) {
        const folder = view.folderByPath(key);
        if (folder) yield [key, folder];
      }
    },
  };
  // The closure read every row these yield, so this is map hits only; it
  // is iterated twice (the stale pass and the planner).
  const baseFiles = function* (): Iterable<SyncFileRecord> {
    const seen = new Set<string>();
    for (const key of keys.keys()) {
      for (const r of rows.baseAtKey(key)) {
        if (seen.has(r.remoteId)) continue;
        seen.add(r.remoteId);
        yield r;
      }
    }
    for (const id of ids) {
      if (seen.has(id)) continue;
      const r = rows.baseFileById(id);
      if (r) {
        seen.add(id);
        yield r;
      }
    }
  };

  return { scan, restriction: { lookup, baseFiles, remoteFolderIds, planBase: rows.planBase(base, baseFiles), shared, listed: (id) => source.getListed(id) !== undefined } };
}

/**
 * Lightweight remote-only reconcile - no local filesystem scan.
 * Only detects remote changes (new, updated, deleted files) by comparing
 * the remote snapshot against stored state. Used when the watcher reports
 * no local changes since the last full reconcile.
 *
 * This saves 15+ seconds of I/O per poll cycle on large file trees (150K files).
 *
 * "No local scan" means no WALK. It does still stat the handful of files it is
 * about to delete - see the deletion block below for why that is not optional.
 */
export async function reconcileRemoteOnly(
  pair: SyncPair,
  remoteInput: RemoteSnapshot | RemoteListing,
  /** Durable base tree; see reconcile(). */
  base: PlannerBaseView,
  onUnknownParent?: (files: RemoteFileInfo[]) => void,
  onDeletionsSuppressed?: OnDeletionsSuppressed,
  /** See reconcile(): case-colliding remote files are left out and reported. */
  onCaseCollisions?: (groups: { remoteId: string; relPath: string }[][]) => void,
): Promise<SyncAction[]> {
  const actions: SyncAction[] = [];
  const remote = toListing(remoteInput, pair.remoteFolderId);
  const side = buildRemoteSide(pair, remote, base);
  const { folderPathMap } = side;
  const unresolved: RemoteFileInfo[] = [];
  const unknownIds = new Set(side.unresolved.map((f) => f.id));

  // Reusing a tracked path with a new id is not a normal remote arrival.
  // Compare the actual local version through the full planner before a
  // download or an obsolete-id deletion can touch that path.
  for (const previous of base.files()) {
    if (!remote.hasFile(previous.remoteId) && side.hasLivePath(normalizeRel(previous.localPath))) {
      return reconcile(pair, remote, base, undefined, undefined, onUnknownParent, onDeletionsSuppressed, undefined, onCaseCollisions);
    }
  }

  // Names that fold to one local path (macOS, Windows) are left out entirely:
  // a new twin must not download over its already-synced sibling. Both names
  // are reported so the user sees the whole group.
  const collidedIds = new Set<string>();
  for (const group of side.collisions) for (const m of group) collidedIds.add(m.remoteId);
  if (side.collisions.length > 0) onCaseCollisions?.(side.collisions);

  // New remote folders → create locally
  for (const [folderId] of remote.folders) {
    const relPath = folderPathMap.get(folderId);
    if (!relPath) continue;
    if (base.folderByPath(relPath)?.remoteId !== folderId) {
      actions.push({ type: "create-local-folder", remoteFolderId: folderId, localDir: pair.localPath, name: relPath });
    }
  }

  // Check each remote file against stored state
  for (const { info: remoteFile, relPath: resolvedPath } of remote.iterFiles()) {
    const remoteId = remoteFile.id;
    if (collidedIds.has(remoteId)) continue;
    // Resolved or placed, and not ignored (undefined for an ignored file,
    // which is skipped, and for an unresolved one, which waits).
    const relPath = side.pathOf(remoteId, resolvedPath);
    if (relPath === undefined && side.isIgnoredFile(remoteId, resolvedPath)) continue;
    const stored = base.fileById(remoteId);

    if (!stored) {
      if (unknownIds.has(remoteId) || !relPath) {
        // Its folder is not in this snapshot: wait for it rather than filing
        // the download at the sync root.
        unresolved.push(remoteFile);
        continue;
      }
      // New remote file → download
      const dir = relPath.includes("/") ? relPath.slice(0, relPath.lastIndexOf("/")) : "";
      actions.push({
        type: "download-new", remoteFile,
        localDir: dir ? join(pair.localPath, dir) : pair.localPath,
      });
    } else if (relPath && normalizeRel(stored.localPath) !== relPath) {
      // Remote file moved → move locally
      actions.push({
        type: "move-local",
        oldLocalPath: join(pair.localPath, stored.localPath),
        newLocalPath: join(pair.localPath, relPath),
        remoteFile, record: stored,
      });
    } else if (remoteContentChanged({ version: remoteFile.current_version, sizeBytes: remoteFile.size_bytes, updatedAt: remoteFile.updated_at }, stored)) {
      // Remote file changed → download update. No `expectedLocal`: this
      // path never scanned the local file, so it assumed the record still
      // describes it, and the record is the executor's baseline. Statting
      // here would let a stale unsynced edit be overwritten silently.
      actions.push({
        type: "download-update", remoteFile,
        localPath: join(pair.localPath, stored.localPath),
        existingRecord: stored,
      });
    }
  }

  if (unresolved.length > 0) onUnknownParent?.(unresolved);

  // ── Remote deletions ───────────────────────────────────────────────
  // A stored id missing from the snapshot means the remote copy is gone. That
  // is one observation with two causes we cannot tell apart: the file really
  // was deleted, or access to it was withdrawn (hidden, permission-restricted
  // or locked subtrees simply stop being listed).
  //
  // This block used to emit delete-local for every one of them and the
  // executor unlinks unconditionally, so a file the user had edited since the
  // last sync was destroyed without a single comparison - and the edit existed
  // nowhere else, because the upload that would have preserved it is exactly
  // what the missing remote record suppresses. So stat the delete candidates
  // (ONLY those - the walk is still skipped, which is what makes this the fast
  // path) and apply reconcile()'s case-4 rule: same situation, same rule. A
  // file that still matches its record is safe to remove; one that does not
  // stays on disk and becomes a conflict for the user to resolve.
  const deleteCandidates: SyncFileRecord[] = [];
  let storedCount = 0;
  // Files under a folder the server reports as locked are not gone (F07):
  // they are kept, and neither deleted nor counted by the valve below.
  const withheldIds = withheldFolders(pair.workspaceId, pair.remoteFolderId);
  const withheld = withheldIds.size > 0 ? withheldPaths(withheldIds, pair.remoteFolderId, base.folders(), pathKey) : null;
  let withheldKept = 0;
  for (const stored of base.files()) {
    storedCount++;
    if (remote.hasFile(stored.remoteId)) continue;
    if (withheld && isUnderWithheld(stored.localPath, withheld, pathKey)) {
      withheldKept++;
      continue;
    }
    deleteCandidates.push(stored);
  }
  if (withheldKept > 0) {
    console.warn(`[sync] Keeping ${withheldKept} local file(s) under folder(s) the server reports as locked - not a deletion.`);
    onDeletionsSuppressed?.(withheldKept, "withheld");
  }

  let deleteCount = 0;
  const guardConflictIds = new Set<string>();
  for (let i = 0; i < deleteCandidates.length; i += STAT_BATCH_SIZE) {
    const batch = deleteCandidates.slice(i, i + STAT_BATCH_SIZE);
    const stats = await Promise.all(
      batch.map((stored) =>
        stat(longPath(join(pair.localPath, stored.localPath))).then(
          (s) => ({ stat: s, err: null as NodeJS.ErrnoException | null }),
          (err: NodeJS.ErrnoException) => ({ stat: null, err }),
        ),
      ),
    );

    for (let j = 0; j < batch.length; j++) {
      const stored = batch[j];
      const absPath = join(pair.localPath, stored.localPath);
      const { stat: s, err } = stats[j];

      if (!s) {
        if (err?.code === "ENOENT") {
          // Already gone from disk. The delete unlinks nothing and only drops
          // the tracking record, which is what we want.
          actions.push({ type: "delete-local", localPath: absPath, record: stored });
          deleteCount++;
        } else {
          // Unreadable is NOT absent (drive spun down, permission flip, AV
          // lock). Same fail-safe the full scan takes with an unreadable
          // directory: change nothing, retry on a healthy pass.
          console.warn(`[sync] Skipping local delete of ${stored.localPath} - cannot stat it (${err?.code ?? "unknown error"}). Will retry.`);
        }
        continue;
      }

      if (!s.isFile()) {
        console.warn(`[sync] Skipping local delete of ${stored.localPath} - it is no longer a regular file.`);
        continue;
      }

      const localStat: LocalFileStat = { sizeBytes: s.size, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs, isDirectory: false };
      if (isLocallyChanged(stored, localStat)) {
        const conflict: SyncConflict = {
          id: genId(),
          pairId: pair.id,
          localPath: absPath,
          remoteName: stored.remoteName,
          remoteId: stored.remoteId,
          localMtimeMs: localStat.mtimeMs,
          remoteUpdatedAt: stored.remoteUpdatedAt,
          localSizeBytes: localStat.sizeBytes,
          remoteSizeBytes: stored.remoteSizeBytes,
          detectedAt: Date.now(),
        };
        guardConflictIds.add(conflict.id);
        actions.push({ type: "conflict", conflict });
        continue;
      }

      actions.push({ type: "delete-local", localPath: absPath, record: stored });
      deleteCount++;
    }
  }

  // Deletion safety valve (same rationale as reconcile): if an implausibly
  // large share of tracked files appear deleted, the remote snapshot is
  // likely incomplete - suppress deletions until a healthy pass. The threshold
  // counts every CANDIDATE, not just the ones that survived the guard above,
  // so routing some of them to conflicts cannot talk the valve out of firing.
  // When it fires, the guard's conflicts go with the deletions: they rest on
  // the same "missing from the snapshot" reading, which is the thing being
  // distrusted.
  if (deleteCandidates.length > 0) {
    // Cumulative (F21): this pair's recent local deletions count too.
    if (exceedsDeletionThreshold(deleteCandidates.length, storedCount, localDeletionLedger.recent(pair.id))) {
      console.warn(`[sync] Suppressing ${deleteCount} local deletion(s) and ${guardConflictIds.size} withheld-file conflict(s) - ${deleteCandidates.length}/${storedCount} tracked files are missing from the snapshot, which exceeds the safety threshold (snapshot likely incomplete).`);
      // The removed deletions ride along so the engine can ask about them
      // (audit S3b), as the full walk's valve has always done.
      onDeletionsSuppressed?.(deleteCandidates.length, "over-threshold", actions.filter((a) => a.type === "delete-local"));
      return actions.filter(
        (a) => a.type !== "delete-local" && !(a.type === "conflict" && guardConflictIds.has(a.conflict.id)),
      );
    }
  }

  return actions;
}

// ── Windowed full plan (two-way) ────────────────────────────────────

/** Base access a windowed full plan needs beyond the planner's view. */
/** See IncrementalScope.renameCandidates. */
export type RenameCandidates = (files: Map<string, LocalFile>) => Promise<Set<string>>;

export interface WindowedIo {
  /** See IncrementalScope.renameCandidates; one memo for the whole walk. */
  renameCandidates?: RenameCandidates;
  baseAtKey(key: string): SyncFileRecord[];
  baseUnder(dirRelPath: string): SyncFileRecord[];
  baseFoldersUnder(dirRelPath: string): string[];
  /** Tracked file paths under a folder ("" = every tracked path), streamed. */
  basePathsUnder(dirRelPath: string): Iterable<string>;
  /** Optional batched reads (see IncrementalScope). */
  baseAtKeys?(keys: readonly string[]): SyncFileRecord[];
  baseByIds?(ids: readonly string[]): SyncFileRecord[];
}

/** One window: whole subtrees, and single paths (a folder's own files, by name range). */
export interface PlanWindow {
  trees: string[];
  paths: string[];
  /** Paths from brand-new local subtrees (not one folder's name range). */
  loose?: true;
}

/** Resolved listed paths under a folder key, from either listing holder. */
function remotePathsUnder(remote: RemoteListing, dirKey: string): Iterable<string> {
  if (remote.listingKind === "sqlite") return (remote as unknown as { relPathsUnderKey(k: string): Iterable<string> }).relPathsUnderKey(dirKey);
  return (function* () {
    const prefix = dirKey === "" ? "" : `${dirKey}/`;
    for (const f of remote.iterFiles()) {
      if (f.relPath !== null && (prefix === "" || pathKey(f.relPath).startsWith(prefix))) yield f.relPath;
    }
  })();
}

/**
 * Split the tree into windows of about `budget` tracked + listed files each,
 * by subtree, without holding the tree: for each folder only its immediate
 * children are counted (from the base and the listing, streamed), plus its
 * own local listing. A child over the budget is split in turn; a folder's own
 * files go in name-range chunks. A subtree that neither side knows (brand-new
 * on this disk) is listed instead and packed into path windows of `budget`
 * entries, so it is bounded like any other part of the tree.
 */
export async function planWindows(
  pair: SyncPair,
  remote: RemoteListing,
  side: RemoteSide,
  base: PlannerBaseView,
  io: WindowedIo,
  budget: number,
  /** Filled with the roots of the brand-new local subtrees, when given. */
  localRoots?: string[],
): Promise<PlanWindow[]> {
  const windows: PlanWindow[] = [];
  const cap = Math.max(1, Math.floor(budget));
  // Every known folder (base and listing), sorted by key once: each split
  // reads only the key range under its own folder instead of every folder.
  const knownFolders: { key: string; rel: string }[] = [];
  for (const f of base.folders()) knownFolders.push({ key: pathKey(f.localPath), rel: f.localPath });
  for (const rel of side.folderPathMap.values()) knownFolders.push({ key: pathKey(rel), rel });
  knownFolders.sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));

  // Local-only subtrees (neither side has a row or folder under them) are
  // pure uploads. They are not counted by the two sides, so as trees they
  // used to land in one window however large; instead their folders and
  // files are listed here and packed into path windows of `cap`.
  let loose: string[] = [];
  const flushLoose = (): void => {
    if (loose.length > 0) windows.push({ trees: [], paths: loose, loose: true });
    loose = [];
  };
  const addLoose = (rel: string): void => {
    loose.push(rel);
    if (loose.length >= cap) flushLoose();
  };
  async function localOnly(dirRel: string, depth: number): Promise<void> {
    const abs = join(pair.localPath, dirRel);
    const name = dirRel.slice(dirRel.lastIndexOf("/") + 1);
    if (shouldIgnoreEntry(name, true, pair.excludedPatterns, abs, false, dirRel)) return; // the walk never enters it
    // Past the depth cap, or unreadable: a tree window, so the walk itself
    // marks the scan incomplete exactly as a single walk would.
    if (depth > MAX_FOLDER_DEPTH) { windows.push({ trees: [dirRel], paths: [] }); return; }
    let entries: Dirent[];
    try {
      entries = await readdir(longPath(abs), { withFileTypes: true });
    } catch {
      windows.push({ trees: [dirRel], paths: [] });
      return;
    }
    addLoose(dirRel);
    const subdirs: string[] = [];
    for (const e of entries) {
      if (e.isFile() && isSyncTempFile(e.name)) continue;
      const rel = `${dirRel}/${e.name}`;
      if (shouldIgnoreEntry(e.name, e.isDirectory(), pair.excludedPatterns, join(abs, e.name), false, rel)) continue;
      if (e.isDirectory()) subdirs.push(rel);
      else if (e.isFile()) addLoose(rel);
    }
    for (const sub of subdirs) await localOnly(sub, depth + 1);
  }

  async function split(dirRel: string, depth: number): Promise<void> {
    const depthSegs = dirRel === "" ? 0 : dirRel.split("/").length;
    const dirKey = dirRel === "" ? "" : pathKey(dirRel);
    const children = new Map<string, { rel: string; count: number; known: boolean }>();
    const direct = new Map<string, string>();
    const note = (relPath: string, counts: boolean): void => {
      const segs = relPath.split("/");
      if (segs.length <= depthSegs) return;
      if (segs.length === depthSegs + 1) {
        if (counts) {
          const key = pathKey(relPath);
          if (!direct.has(key)) direct.set(key, relPath);
        }
        return;
      }
      const childRel = segs.slice(0, depthSegs + 1).join("/");
      const key = pathKey(childRel);
      const c = children.get(key);
      if (c) { if (counts) c.count++; } else children.set(key, { rel: childRel, count: counts ? 1 : 0, known: true });
    };
    for (const rel of io.basePathsUnder(dirRel)) note(rel, true);
    for (const rel of remotePathsUnder(remote, dirKey)) note(rel, true);
    // Folders with no files below them still need a window (to be created).
    const prefix = dirKey === "" ? "" : `${dirKey}/`;
    for (let i = prefix === "" ? 0 : lowerBoundKey(knownFolders, prefix); i < knownFolders.length; i++) {
      const { key: fk, rel } = knownFolders[i];
      if (prefix !== "" && !fk.startsWith(prefix)) break;
      const segs = rel.split("/");
      if (segs.length <= depthSegs) continue;
      const childRel = segs.slice(0, depthSegs + 1).join("/");
      const key = pathKey(childRel);
      if (!children.has(key)) children.set(key, { rel: childRel, count: 0, known: true });
    }
    // What is on disk here: new local folders and files.
    const entries = await readdir(longPath(dirRel === "" ? pair.localPath : join(pair.localPath, dirRel)), { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      const rel = dirRel === "" ? e.name : `${dirRel}/${e.name}`;
      const key = pathKey(rel);
      if (e.isDirectory()) {
        if (!children.has(key)) children.set(key, { rel, count: 0, known: false });
      } else if (!direct.has(key)) {
        direct.set(key, rel);
      }
    }

    let batch: string[] = [];
    let batchCount = 0;
    const flush = (): void => {
      if (batch.length > 0) windows.push({ trees: batch, paths: [] });
      batch = [];
      batchCount = 0;
    };
    const sortedChildren = [...children.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    for (const [, child] of sortedChildren) {
      if (!child.known) {
        localRoots?.push(child.rel);
        await localOnly(child.rel, depth + 1);
        continue;
      }
      if (child.count > cap && depth < MAX_FOLDER_DEPTH) {
        await split(child.rel, depth + 1);
        continue;
      }
      if (batch.length > 0 && batchCount + child.count > cap) flush();
      batch.push(child.rel);
      batchCount += child.count;
    }
    flush();
    const files = [...direct.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([, rel]) => rel);
    for (let i = 0; i < files.length; i += cap) windows.push({ trees: [], paths: files.slice(i, i + cap) });
  }

  await split("", 0);
  flushLoose();
  return windows;
}

/** Owner of a path under a brand-new local subtree: only its own window ever plans it. */
const LOCAL_ONLY = -1;

/** The absolute path a file action is about (its decision's path). */
function actionAnchor(a: SyncAction): string {
  switch (a.type) {
    case "download-new": return join(a.localDir, a.remoteFile.name);
    case "download-update":
    case "upload-new":
    case "upload-update":
    case "delete-local": return a.localPath;
    case "delete-remote": return a.record.localPath;
    case "move-local":
    case "move-remote": return a.newLocalPath;
    case "conflict": return a.conflict.localPath;
    case "create-remote-folder": return a.localPath;
    case "create-local-folder": return join(a.localDir, a.name);
  }
}

/**
 * Which window owns a path key: the window whose subtree holds it, or whose
 * name range of one folder's files holds it. Every window that plans a
 * decision plans it identically (the closure gives each the same inputs), and
 * the owner always plans the decisions at its own paths, so copies from other
 * windows can be dropped without remembering them. LOCAL_ONLY for paths under
 * a brand-new local subtree (no other window can reach them: they have no
 * base or listed rows); undefined when no window owns the path (then the
 * caller falls back to a key set).
 */
function windowOwners(windows: PlanWindow[], localRoots: string[]): (key: string) => number | undefined {
  const trees = new Map<string, number>();
  const ranges = new Map<string, { lo: string; hi: string; idx: number }[]>();
  windows.forEach((w, idx) => {
    for (const t of w.trees) trees.set(pathKey(t), idx);
    if (w.loose || w.paths.length === 0) return;
    // A folder's own files, sorted by key and chunked: one contiguous range.
    const first = pathKey(w.paths[0]);
    const last = pathKey(w.paths[w.paths.length - 1]);
    const dir = first.slice(0, Math.max(0, first.lastIndexOf("/")));
    const list = ranges.get(dir);
    if (list) list.push({ lo: first, hi: last, idx }); else ranges.set(dir, [{ lo: first, hi: last, idx }]);
  });
  const local = new Set(localRoots.map(pathKey));
  return (key) => {
    for (let k = key; ; ) {
      const t = trees.get(k);
      if (t !== undefined) return t;
      if (local.has(k)) return LOCAL_ONLY;
      const cut = k.lastIndexOf("/");
      if (cut === -1) break;
      k = k.slice(0, cut);
    }
    const dir = key.slice(0, Math.max(0, key.lastIndexOf("/")));
    for (const r of ranges.get(dir) ?? []) if (key >= r.lo && key <= r.hi) return r.idx;
    return undefined;
  };
}

/** One action's identity, for dropping the copy a second window plans. */
function actionKey(a: SyncAction): string {
  switch (a.type) {
    case "create-local-folder": return `clf|${a.remoteFolderId}|${a.name}`;
    case "create-remote-folder": return `crf|${a.localPath}`;
    case "download-new": return `dn|${a.remoteFile.id}`;
    case "download-update": return `du|${a.remoteFile.id}`;
    case "upload-new": return `un|${a.localPath}`;
    case "upload-update": return `uu|${a.existingRecord.remoteId}|${a.localPath}`;
    case "delete-local": return `dl|${a.record.remoteId}`;
    case "delete-remote": return `dr|${a.remoteId}`;
    case "move-local": return `ml|${a.record.remoteId}`;
    case "move-remote": return `mr|${a.record.remoteId}`;
    case "conflict": return `c|${a.conflict.remoteId}|${a.conflict.localPath}`;
  }
}

/**
 * reconcile() for a large tree in windows, so the peak memory follows the
 * biggest window instead of the tree (the walk's map of every local file and
 * the planner's sets over every id were ~650-700 MB at a million files).
 *
 * Each window is planned exactly as reconcileIncremental plans a scope: the
 * subtrees (and single paths) are widened by the same closure, so a decision
 * that reads a key in another window (a rename from one subtree to another,
 * a base row whose remote copy now lives elsewhere) still sees every input
 * it reads, and the windows' union covers every key a full plan covers. A
 * decision seen by two windows comes out identical from both and is kept
 * once. Everything global waits for the end of the whole walk: collisions
 * and unknown parents are reported once, stale records only if no window was
 * incomplete, and the mass-deletion valve runs once over every window's
 * deletions against the FULL tracked count; one unreadable folder anywhere
 * withholds every deletion, as in a single walk. Nothing is returned (so
 * nothing executes, deletions included) before the last window is planned.
 *
 * reconciler-windowed.test.ts holds it to reconcile() on random histories.
 * Trees within the budget take reconcile() itself.
 */
export async function reconcileWindowed(
  pair: SyncPair,
  remoteInput: RemoteSnapshot | RemoteListing,
  base: PlannerBaseView,
  io: WindowedIo,
  budget: number,
  onScanProgress?: ScanProgress,
  onSkippedTooLarge?: (relPaths: string[]) => void,
  onUnknownParent?: (files: RemoteFileInfo[]) => void,
  onDeletionsSuppressed?: OnDeletionsSuppressed,
  onStaleRecords?: (remoteIds: string[]) => void,
  onCaseCollisions?: (groups: { remoteId: string; relPath: string }[][]) => void,
  onScanned?: (scan: { incomplete: boolean }) => void,
): Promise<SyncAction[]> {
  const remote = toListing(remoteInput, pair.remoteFolderId);
  if (countBase(base) + remote.fileCount() <= budget) {
    return reconcile(pair, remote, base, onScanProgress, onSkippedTooLarge, onUnknownParent,
      onDeletionsSuppressed, onStaleRecords, onCaseCollisions, onScanned, io.renameCandidates);
  }
  // The walk must start where reconcile's does: an unreadable or missing
  // root is an incomplete scan, never an empty tree.
  const rootReadable = await readdir(longPath(pair.localPath)).then(() => true, () => false);
  const side = buildRemoteSide(pair, remote, base);
  const shared = walkShared(side, base);
  const localRoots: string[] = [];
  const windows = await planWindows(pair, remote, side, base, io, budget, localRoots);
  const ownerOf = windowOwners(windows, localRoots);
  const acc: WindowAcc = { skipped: [], stale: [], incomplete: !rootReadable };
  // Dedupe by key only where it is needed (see windowOwners): folder actions
  // (an ancestor folder is probed by many windows) and file actions whose
  // path no window owns. A file action at a path a window owns is kept from
  // that window only, so the walk no longer holds a key per action.
  const seen = new Set<string>();
  const actions: SyncAction[] = [];
  const fileActions: SyncAction[] = [];
  let scannedFiles = 0;
  let scannedFolders = 0;
  for (let wi = 0; wi < windows.length; wi++) {
    const w = windows[wi];
    const scope: IncrementalScope = {
      paths: w.paths, trees: w.trees, remoteFileIds: [], remoteFolders: [],
      baseAtKey: io.baseAtKey, baseUnder: io.baseUnder, baseFoldersUnder: io.baseFoldersUnder,
      baseAtKeys: io.baseAtKeys, baseByIds: io.baseByIds,
      assumeIncomplete: !rootReadable,
    };
    const { scan, restriction } = await scopeScan(pair, remote, side, base, scope, shared);
    scannedFiles += scan.files.size;
    scannedFolders += scan.dirs.size;
    onScanProgress?.(scannedFiles, scannedFolders);
    const confirmedMissing = io.renameCandidates ? await io.renameCandidates(scan.files) : undefined;
    for (const a of planFromScan(pair, remote, side, base, scan, restriction, {}, acc, confirmedMissing)) {
      const isFolder = a.type === "create-local-folder" || a.type === "create-remote-folder";
      const owner = isFolder ? undefined : ownerOf(pathKey(toRelPath(pair.localPath, actionAnchor(a))));
      if (owner === undefined) {
        const key = actionKey(a);
        if (seen.has(key)) continue;
        seen.add(key);
      } else if (owner !== wi && owner !== LOCAL_ONLY) {
        continue; // the owning window plans the same decision and keeps it
      }
      (isFolder ? actions : fileActions).push(a);
    }
  }
  seen.clear();
  // Folder actions first, as before; appended in place, no third array.
  for (const a of fileActions) actions.push(a);
  fileActions.length = 0;
  // A row whose file moved into another window was planned twice: as the
  // move (from the window that holds the new path) and, from the window that
  // holds its old path and found nothing there, as a deletion. The move is
  // the whole plan for that id.
  const moved = new Set<string>();
  for (const a of actions) if (a.type === "move-remote") moved.add(a.record.remoteId);
  if (moved.size > 0) {
    let w = 0;
    for (const a of actions) if (!(a.type === "delete-remote" && moved.has(a.remoteId))) actions[w++] = a;
    actions.length = w;
  }
  onScanned?.({ incomplete: acc.incomplete });
  if (acc.skipped.length > 0) onSkippedTooLarge?.([...new Set(acc.skipped)]);
  if (side.unresolved.length > 0) onUnknownParent?.(side.unresolved);
  if (side.collisions.length > 0) onCaseCollisions?.(side.collisions);
  if (!acc.incomplete && acc.stale.length > 0) onStaleRecords?.([...new Set(acc.stale)]);

  // The same withheld-folder rule and valve as a whole-tree plan.
  return guardPlannedDeletions(pair, base, dropWithheld(pair, base, remote, actions, onDeletionsSuppressed), acc.incomplete, onDeletionsSuppressed);
}
