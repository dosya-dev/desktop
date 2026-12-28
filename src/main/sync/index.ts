import { EventEmitter } from "events";
import { access, lstat, readdir, stat, statfs, unlink, mkdir } from "fs/promises";
import { join, resolve, sep, basename, dirname } from "path";
import { toRelPath, normalizeRel, pathKey, absKey, longPath } from "./paths";
import { baselineFor, baselineFromStat, localMatchesRecord, LocalChangedDuringDownloadError, updateMayReplace } from "./download-guard";
import { moveNoReplace, NameTooLongError, occupiedByOtherFile, prepareSafeSyncPath, prepareSyncTrashPath, SensitiveSyncPathError, UnsafeSyncPathError } from "./filesystem-safety";
import { Arrivals, ProtectedFolders } from "./sensitive-moves";
import { sensitiveMoveReason, sensitiveWriteReason } from "./sensitive-root";
import { EXCLUDE_RULES_VERSION, icloudStandInName, isRemotePathIgnored, pathIgnoreTest, REMOTE_FOLDS_CASE, SYNC_TRASH_DIR } from "./ignore-rules";
import { loadConfig, saveConfig, loadPairState, deletePairState, openSyncIndex, syncStateDir, setSyncDataDir } from "./config";
import type { SyncIndex, PairMeta } from "./index-db";
import { migrateJsonStateIfNeeded } from "./index-migrate";
import { mergeStatusPairs } from "./status-merge";
import { toFileErrorStatus, pendingFileCount, assembleSyncStatus, FILE_ERROR_LIST_CAP, countConflictsByPair, pageConflicts } from "./status-assembly";
import { plan, filterOpsForMode, type BaseView, type LocalFile, type PlanOp } from "./planner";
import { Backpressure } from "./async-queue";
import type { QueuedOp } from "./index-db";
import { indexPathKey } from "./index-db";
import { forbiddenSyncRootReason } from "./system-paths";
import { homedir, tmpdir, hostname, totalmem, cpus } from "os";
import { RemoteClient, RateLimitError, MaintenanceError, RemoteRefusedError, UploadNotCleanError, type DownloadLanding } from "./remote-client";
import { ONE_SHOT_MAX_BYTES } from "./one-shot-upload";
import { directConcurrencyFor, partConcurrencyFor } from "./transfer-concurrency";
import { Semaphore, runPool } from "./pool";
import { LocalWatcher, MAX_PENDING_EVENTS, MAX_WATCHED_DIRS, MAX_WATCHED_FILES, NATIVE_MAX_RAW_PATHS, NATIVE_MAX_WALK_EVENTS, NATIVE_RESOLVE_PARALLEL, type WatchEvent, shouldIgnoreEntry, ignoreReason } from "./local-watcher";
import type { MissingDescription } from "./native-watcher";
import { RemotePoller, SnapshotUnavailableError, TruncatedListingError, type RemoteSnapshot } from "./remote-poller";
import { SqliteRemoteStore, toListing, isRemoteListing, type ListedFile, type RemoteListing } from "./remote-store";
import { changedSince, pullCollisions, pullDelta, pullNotListedCount, pullNotListedPages, pullOutOfStep, type PullBase } from "./pull-plan";
import { reconcileWindowed, reconcileIncremental, reconcileRemoteOnly, isSyncTempFile, removeStaleSyncTemp, type WindowedIo, type RenameCandidates } from "./reconciler";
import {
  collectLocalDeletions, deletionDecision, exceedsDeletionThreshold, removeLocalFile,
  localDeletionLedger, withheldFolders, withheldPaths, isUnderWithheld,
  deletionSuppressedNotice, type SuppressionReason, type TrackedSnapshot,
  HELD_SAMPLE_MAX, heldStillMissing, neverMaterialisedLocally, isAdoptedRecord, DELETION_NOT_SENT_MESSAGE,
  type LocalDeletionEvent,
} from "./deletion-guard";
import { applyDownloadedMtime, expectedVersionFor, isVersionConflict, isVersionTargetGone, shouldSendVersionGuard, sourceMtimeSeconds } from "./upload-metadata";
import { OFFLINE_MESSAGE, isNetworkErrorMessage, isOfflineError } from "./network-errors";
import {
  unknownParentError, isUnknownParentError,
  resolveParentFolderId, missingParentError,
} from "./remote-paths";
import { FOLDS_CASE, isCaseCollisionError } from "./case-collisions";
import { syncDirectory } from "./dir-sync";
import { syncRootProblem, SyncRootUnavailableError } from "./sync-root-check";
import { hashFile, hashFileDigests } from "./hash";
import { pinUploadSource, sourceStat, unpinSource, type PinToken } from "./source-pin";
import { chunkFile, hashAndChunkFile } from "./chunker";
import { markRenameCandidates as markRenameCandidatesIn, selectRenameCandidates, pairRenamesAfterWalk } from "./rename-candidates";
import { blockTrackingApplies, shouldAttemptDelta, deltaIsWorthIt } from "./delta-eligibility";
import { conflictCopyName, mayAutoKeepBoth, splitExtension, withRoomFor, AUTO_KEEP_BOTH_COOLDOWN_MS } from "./conflict-name";
import { diskTakesName } from "./long-names";
import { createOpCountCache } from "./op-count-cache";
import { ConflictStore } from "./conflict-store";
import type { EnvProvider } from "./env-provider";
import type { AccessHandle } from "./bookmarks";
import { createElectronEnv } from "./electron-env";
import { existsSync } from "fs";
import { computeBudget, type ResourceBudget } from "../resource-budget";
import type {
  SyncConfig,
  SyncPair,
  SyncPairState,
  SyncStatus,
  SyncPairRuntimeStatus,
  SyncNotice,
  SyncPairStatus,
  ActiveTransfer,
  SyncConflict,
  SyncAction,
  SyncMode,
  RemoteFileInfo,
  SyncFileRecord,
  SyncFolderRecord,
  SyncFileError,
  PendingDeletionStatus,
  DeletionDirection,
  ConflictPage,
  ConflictPageQuery,
  ConflictResolution,
  DosyaItemRef,
} from "./types";

// ── Constants ───────��────────────────────────────────���──────────────

const RECENT_DOWNLOAD_TTL_MS = 120_000; // suppress watcher events for 2 min after download (large files can take >10s)
const SESSION_RECOVERY_MS = 30_000; // check for session recovery every 30s
/** Ops claimed per drain cycle. */
const OPS_BATCH = 200;
/** Completed ops are kept this long for resume clarity, then swept. */
const OPS_RETENTION_MS = 24 * 60 * 60 * 1000;
/** How often a running engine sweeps them (it used to happen only at start). */
const OPS_SWEEP_EVERY_MS = 60 * 60 * 1000;
/** Files given a content hash per idle pass. Bounded so it never competes. */
const HASH_BACKFILL_BATCH = 500;
const MAX_FILE_RETRIES = 5; // max retry attempts per persistently failing file
/** After this many downloads in a row that failed it is not about the files, and a pull pass ends. */
const MAX_FAILED_DOWNLOADS_IN_A_ROW = 3;
/** Names tried for a conflict copy on the server before the user is asked. */
const CONFLICT_COPY_NAMES = 5;
/** A ledger row not attempted for this long is dropped (pruneStaleErrors). */
const ERROR_PRUNE_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Error rows checked against the disk per pass (dropErrorsOfGonePaths). */
const GONE_ERRORS_PER_PASS = 2_000;
/**
 * Above this an upload goes in parts and takes a while; two-way execution
 * keeps such files to one slot while smaller ones wait (F15). The one-shot
 * ceiling, so "small" is exactly what goes up in a single request.
 */
const LARGE_UPLOAD_BYTES = ONE_SHOT_MAX_BYTES;
/** A two-way cycle with at least this many new small files sends them through
 *  the manifest route (one metadata request per batch, bytes straight to R2),
 *  as the push scan always has (F16). Fewer go one-shot: three sequential
 *  round trips for a manifest batch cost more than a handful of parallel
 *  one-shot PUTs, and the Worker request count is a wash below this. */
const TWO_WAY_MANIFEST_MIN_FILES = 8;

const sizeOfUpload = (a: SyncAction): number => (a.type === "upload-new" || a.type === "upload-update" ? a.stat.sizeBytes : 0);
/** Immediate re-sends of an upload the server committed while the file was still changing. */
const UNCLEAN_UPLOAD_RETRIES = 2;
/** tryDeltaUpload's answer when a pause or stop interrupted it: do not upload at all. */
const DELTA_STOPPED = Symbol("delta-stopped");
/** Index meta key prefix: this pair's first sync after a folder move runs keep-both. */
const KEEP_BOTH_UNTIL_SYNCED = "keep_both_until_synced:";
/** Rescan interval when live watching was abandoned (tree too big - EMFILE). */
const DEGRADED_RESCAN_MS = 15 * 60 * 1000;

// Two-way incremental planning (reconcileIncremental).
/** Safety walk of the whole tree even when nothing says it is needed. */
const TWO_WAY_SAFETY_FULL_MS = 6 * 60 * 60 * 1000;
/**
 * How long to wait before the next full walk of a tree nobody watches live
 * (a degraded watcher), push and two-way alike. 15 minutes, doubling with
 * each walk to an hour while the app is visible; two hours while hidden.
 * A degraded tree is a big one: a walk every five minutes was a steady
 * share of a core spent finding nothing.
 */
export function unwatchedWalkIntervalMs(walksSoFar: number, visible: boolean): number {
  if (!visible) return 2 * 60 * 60 * 1000;
  return Math.min(DEGRADED_RESCAN_MS * 2 ** Math.max(0, Math.min(walksSoFar, 8)), 60 * 60 * 1000);
}
/**
 * How long a pair waits after a run that failed before it is tried again: a
 * minute, doubling with every attempt that fails as well, up to half an hour.
 */
export function failedRunPauseMs(attemptsSoFar: number): number {
  return Math.min(60_000 * 2 ** Math.max(0, Math.min(attemptsSoFar, 8)), 30 * 60_000);
}
/** Pull modes: a full out-of-step selection at least every this many passes. */
const PULL_FULL_SELECTION_EVERY = 20;
/** Pull modes: a change set larger than this is selected in full instead. */
const PULL_MAX_DELTA_CHANGES = 5_000;

/** After a full walk withheld deletions, walk again this soon. */
const TWO_WAY_RETRY_FULL_MS = 5 * 60 * 1000;
/** More pending watcher paths than this: walk instead of planning each (by device tier). */
const TWO_WAY_MAX_PENDING_PATHS = { standard: 20_000, low: 8_000 } as const;
/** More remote changes than this: walk instead of planning each (by device tier). */
const TWO_WAY_MAX_REMOTE_CHANGES = { standard: 20_000, low: 8_000 } as const;
/** Push walk: rename candidates held until the walk ends (by device tier). */
const MAX_HELD_RENAME_CANDIDATES = { standard: 20_000, low: 8_000 } as const;

/** Why live watching stopped, for the Activity log. */
function degradedWatchCause(reason?: string): string {
  if (reason === "watch-errors") return "Live folder watching kept failing";
  if (reason === "dir-cap") return "Folder has more subfolders than live watching allows";
  if (reason === "file-cap") return "Folder has more files than live watching allows";
  return "Folder too large to watch live";
}

/** Why live watching stopped, for the notice on the Sync page. */
function degradedWatchNotice(reason?: string): string {
  if (reason === "watch-errors") return "This computer stopped reporting changes in this folder.";
  if (reason === "file-cap") return "This folder has too many files to watch live.";
  return "This folder has too many subfolders to watch live.";
}

/**
 * Whether an upload failure is worth giving up on immediately, or should be
 * left to the normal MAX_FILE_RETRIES ladder.
 *
 * The distinction matters most on Windows: antivirus, Search Indexer and
 * ordinary applications take brief exclusive locks, which surface as EPERM or
 * EACCES. Those were being matched by a bare `includes("permission")` - the
 * same test meant for the server's "You don't have permission..." 403 - so one
 * unlucky moment marked a file permanently failed and no later cycle would
 * ever retry it. The OS codes are therefore checked FIRST, because the text of
 * "EPERM: operation not permitted" contains "permitted", not "permission",
 * but EACCES messages do read "permission denied".
 */
function isPermanentUploadError(message: string): boolean {
  if (/\b(EPERM|EACCES|EBUSY|ETXTBSY|EAGAIN|EMFILE|ENFILE)\b/.test(message)) return false;
  if (message.includes("quota")) return true;
  if (message.toLowerCase().includes("permission")) return true;
  return false;
}

/**
 * The server said no on purpose: a 403 to a delete, move or rename. Read from
 * the status rather than the text because not every refusal says
 * "permission" ("This file is locked and cannot be deleted" is one), and
 * because a permission the caller does not hold is not going to appear by
 * retrying next cycle.
 */
function isPermissionRefusal(err: unknown): boolean {
  return err instanceof RemoteRefusedError && err.status === 403;
}

/** What stands before the server's reason at a folder it did not take. */
const FOLDER_REFUSED = "Could not create the folder on the server: ";

/** The server looked at this one folder and said no. Any other failure is about more than the folder. */
function isFolderRefusal(err: unknown): err is RemoteRefusedError {
  return err instanceof RemoteRefusedError && err.status >= 400 && err.status < 500;
}

/** Nothing else gets through either while this lasts, so the run ends here. */
function endsTheRun(err: unknown): boolean {
  return (err as Error | undefined)?.message === "SESSION_EXPIRED" || isRateLimitError(err) || err instanceof MaintenanceError || isOfflineError(err);
}

/** No room left. Every other download would fail in the same way. */
function isDiskFull(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOSPC" || code === "EDQUOT";
}

// ── Runtime types ───���───────────────────────────────────────────────

/** Downloads that landed but are not yet durable-and-recorded; see flushLanded. */
interface LandedBatch {
  dirs: Set<string>;
  records: SyncFileRecord[];
  /** When the oldest unflushed landing was noted; 0 while empty. */
  firstAt: number;
}

function newLandedBatch(): LandedBatch {
  return { dirs: new Set(), records: [], firstAt: 0 };
}

/**
 * A pending batch is flushed (directories fsynced once, then its rows written
 * in one transaction) when it holds this many records or its oldest landing
 * is this old. Bounds what a quit, update-restart or crash in the middle of a
 * long download phase can leave unrecorded: a landed file with no row comes
 * back next cycle as a both-sides-present file with no history, which costs
 * a conflict per file. 200 rows keeps the per-slice fsync cost negligible.
 */
const LANDED_FLUSH_RECORDS = 200;
const LANDED_FLUSH_MS = 1_000;

interface PairRuntime {
  pair: SyncPair;
  state: SyncPairState;
  watcher: LocalWatcher | null;
  poller: RemotePoller | null;
  /** What is known about the folders around protected files (see foldersOf). */
  protectedFolders?: ProtectedFolders;
  /** Releases the sandbox grant for this pair's folder. Null outside Mac App Store builds. */
  releaseFolderAccess?: (() => void) | null;
  status: SyncPairStatus;
  errorMessage: string | null;
  syncing: boolean;
  /** A pull-mode keep-both vacated a path during a run; poll again when the
   *  run ends so the server copy lands there. */
  repollAfterSync?: boolean;
  /** Pull modes: the newest snapshot that arrived while a run was in
   *  flight. Applied as soon as that run ends instead of being dropped. */
  remotePending?: RemoteSnapshot | SqliteRemoteStore | null;
  /**
   * Pull modes: whether the next pass may plan from the store's change set
   * (see handleRemoteChanges). lastGen is the full listing the last
   * successful full selection saw; needsFull is set by any failed pass.
   */
  pullPlan?: { lastGen: number; deltaPasses: number; needsFull: boolean };
  /** Pull modes: the next pass to start looks at the whole listing. Apart from
   *  pullPlan because the end of a running pass rewrites that one. */
  pullAll?: boolean;
  /** Download batches still collecting landings, so stop() can flush them. */
  pendingLanded?: Set<LandedBatch>;
  /** Folders the server did not take in this run (see makeRemoteFolder). */
  refusedFolders?: Set<string>;
  queuedSync: boolean;
  /** Watcher events that arrived while a sync was in flight, deduped by path.
   *  Drained after the sync so deletes/moves aren't lost (a plain rescan
   *  only re-discovers additions). */
  queuedEvents: Map<string, WatchEvent>;
  /** Set when queuedEvents overflowed and we fell back to a full rescan. */
  queuedOverflow: boolean;
  /** Timer for auto-resuming after rate limit pause */
  rateLimitResumeTimer: ReturnType<typeof setTimeout> | null;
  /** The next attempt after a run that failed (see retryLater), and how many
   *  attempts were made since a run last worked. */
  retryTimer?: ReturnType<typeof setTimeout> | null;
  retries?: number;
  /** Paused by the app (sleep, battery) and not by the user. */
  pausedByApp?: boolean;
  /** Periodic rescan timer used when the watcher degraded (tree too large). */
  rescanTimer: ReturnType<typeof setInterval> | null;
  /** Full walks since live watching stopped; spaces the next one out. */
  unwatchedWalks?: number;
  /** Non-fatal conditions surfaced to the UI, keyed by kind so a repeating
   *  condition updates its notice instead of stacking duplicates. */
  notices: Map<SyncNotice["kind"], SyncNotice>;
  /**
   * A large local deletion held back from the cloud until the user decides
   * (status "needs-confirmation"). In-memory on purpose: if the app dies
   * with the question open, the next start rescans and the cloud copies are
   * simply kept - the safe default. See holdPendingDeletion().
   */
  pendingDeletion: PendingDeletion | null;
  /** Total files in the current batch operation (scan/reconcile). 0 when idle. */
  totalFilesInBatch: number;
  /** Files completed so far in the current batch. */
  completedFilesInBatch: number;
  /** Total bytes across all files in the current batch. */
  totalBytesInBatch: number;
  /** Bytes completed so far in the current batch (finished files only). */
  completedBytesInBatch: number;
  /** When the current batch started (epoch ms). */
  batchStartedAt: number;
  /** Current sync phase. */
  phase: "scanning" | "transferring" | null;
  /** Files discovered so far during scan walk. */
  scannedFiles: number;
  /** Folders discovered so far during scan walk. */
  scannedFolders: number;
  /** Human-readable status text. */
  statusText: string;
  /**
   * True when the next two-way reconcile must walk the whole tree: at start,
   * after "Sync now", resume, a watcher overflow or degradation, a failed
   * cycle. Watcher batches no longer set it; they fill pendingPaths instead.
   */
  localDirty: boolean;
  /**
   * Two-way: paths the watcher reported since the last plan that consumed
   * them (relative path -> true for a folder whose subtree is in scope).
   * Planned incrementally (reconcileIncremental) instead of by a full walk.
   */
  pendingPaths?: Map<string, boolean>;
  /** Two-way: a full plan withheld deletions; walk again from this time. */
  retryFullAt?: number;
  /** Two-way: the last full walk could not read everything. */
  lastFullScanIncomplete?: boolean;
  /** Two-way: the once-per-session safety walk while hidden was spent. */
  hiddenSafetyScanDone?: boolean;
  /** Timestamp of the last full local scan (for periodic consistency checks). */
  lastFullLocalScanAt: number;
  /** When the current sync cycle began (prep phases included). 0 when idle. */
  syncStartedAt: number;
  /** Last time this pair reported forward progress - drives the stall watchdog. */
  lastProgressAt: number;
  /** Throttle for periodic "still scanning/fetching…" progress logs. */
  lastProgressLogAt: number;
}

/** A held local deletion: what would be removed from the cloud on confirm. */
/** Files per window of a two-way full plan, by device tier (see fullPlanWindow). */
const FULL_PLAN_WINDOW = { standard: 50_000, low: 20_000 } as const;

type MoveLocal = Extract<SyncAction, { type: "move-local" }>;

interface PendingDeletion {
  /** Files the user is asked about: the count shown. */
  count: number;
  /** See DeletionDirection: which side they vanished from. */
  direction: DeletionDirection;
  /** The first HELD_SAMPLE_MAX of them, for display only. */
  sample: { remoteId: string; localPath: string }[];
  heldAt: number;
  /**
   * The exact set lives in the index's held_deletions table, written when
   * the hold is made; confirm deletes only rows of it that are still
   * missing. Never re-derived from folders: a folder holds rows the user
   * never deleted (downloads that never happened), and re-deriving swept
   * them in.
   */
}

interface UploadOptions {
  /** "keep-local" = the user overruled the server, so send no version guard
   *  (fix round 1, F4) - otherwise the retry 409s forever. */
  reason?: "sync" | "keep-local";
  /** A server file to replace when no base record names one (see
   *  verifyManifestSkips), with the version read for its guard. */
  existingFileId?: string;
  expectedVersion?: number | null;
  /** The server folder to send it to, for a pair that keeps no folder rows. */
  folderId?: string;
}

/** One file the push scan queued for upload. */
type UploadEntry = {
  absPath: string; relPath: string; isNew: boolean; sizeBytes: number;
  /** A server file this upload replaces although no base record ties the two
   *  (a manifest-skipped name whose bytes did not match), and the version
   *  read from the server for its guard. */
  existingFileId?: string;
  expectedVersion?: number | null;
};
/** A file whose size says nothing about a change: its mtime is another one, or
 *  its record only says what the server has. The content decides. */
type NeedsHashEntry = { absPath: string; relPath: string; sizeBytes: number; record: import("./types").SyncFileRecord };

/** What the server says about one file right now. */
type ServerVersion = NonNullable<Awaited<ReturnType<RemoteClient["getFileIntegrity"]>>>;

/** A file here as it was when its content was looked at. */
interface LocalCopy { size: number; mtimeMs: number; md5?: string }

/** Whether two copies hold the same bytes; null when there is no telling. */
type ContentCheck = { same: false } | ({ same: true } & LocalCopy) | null;

/** Which file on the server a record is about. */
type ServerFile = Pick<RemoteFileInfo, "id" | "name" | "folder_id" | "updated_at" | "current_version">;

/** The record of a file here that is exactly this server version. */
function syncedRecord(relPath: string, remote: ServerFile, server: ServerVersion, local: LocalCopy): SyncFileRecord {
  return {
    remoteId: remote.id,
    remoteName: remote.name,
    remoteFolderId: remote.folder_id,
    remoteSizeBytes: server.sizeBytes,
    remoteUpdatedAt: Number.isFinite(server.updatedAt) ? server.updatedAt : remote.updated_at,
    remoteVersion: Number.isFinite(server.version) ? server.version : remote.current_version,
    localPath: relPath,
    localSizeBytes: local.size,
    localMtimeMs: local.mtimeMs,
    onDisk: true,
    contentHash: local.md5,
    syncedAt: Date.now(),
  };
}

/** What the server's list says about a file's content, for a row nobody has confirmed here yet. */
function listedContent(f: RemoteFileInfo): NonNullable<SyncFileRecord["listed"]> {
  const saved = Number(f.source_modified_at);
  const sha256 = String(f.content_hash ?? "").toLowerCase();
  return {
    mtimeSeconds: Number.isSafeInteger(saved) && saved > 0 ? saved : null,
    sha256: /^[0-9a-f]{64}$/.test(sha256) ? sha256 : null,
  };
}

/**
 * Whether a file that was here before the pair is the one the server's list
 * names, without reading it: it has the size and the date of that one, or
 * both are empty. The size alone says nothing. A database or a disk image
 * keeps its size through every change.
 */
function isAsListed(record: SyncFileRecord, file: LocalFile): boolean {
  if (record.localSizeBytes !== file.sizeBytes) return false;
  const saved = record.listed?.mtimeSeconds;
  return file.sizeBytes === 0 || (!!saved && sourceMtimeSeconds(file.mtimeMs) === saved);
}

/** This computer is the source of the pair: nothing on the server is brought here. */
function isUploadOnly(pair: SyncPair): boolean {
  const mode = pair.syncMode || "push-safe";
  return mode === "push" || mode === "push-safe";
}

/** The server is the source of the pair: nothing here is sent to it. */
function isDownloadOnly(pair: SyncPair): boolean {
  return pair.syncMode === "pull" || pair.syncMode === "pull-safe";
}

/** Whether a listed file has the content its row knows: at most its name or folder is another. */
function isSameVersion(listed: ListedFile, record: SyncFileRecord): boolean {
  return listed.version === record.remoteVersion && listed.sizeBytes === record.remoteSizeBytes;
}

/** Neither version of a file that changed on both sides is ever given up. */
function keepsBoth(pair: SyncPair): boolean {
  return (pair.conflictStrategy || "keep-both") === "keep-both";
}

/** Waiting for the user or for a timer: no run may start, or end, over it. */
function isParked(rt: PairRuntime): boolean {
  return rt.status === "paused" || rt.status === "rate-limited" || rt.status === "needs-confirmation" || rt.status === "needs-permission";
}

/** Signed out, or switched off on the web: only the user can end either. */
function waitsForTheUser(rt: PairRuntime): boolean {
  return rt.status === "error" && (rt.errorMessage === SESSION_EXPIRED_MESSAGE || rt.errorMessage === DISABLED_ON_WEB_MESSAGE);
}

/** The folder was missing when the pair was started: nothing watches or polls. */
function neverStarted(rt: PairRuntime): boolean {
  return rt.status === "error" && !rt.watcher && !rt.poller;
}

/** The relative path a step-5 action is about, for its ledger row. */
function actionRelPath(root: string, action: SyncAction): string | null {
  switch (action.type) {
    case "move-local": return toRelPath(root, action.newLocalPath);
    case "move-remote": return toRelPath(root, action.newLocalPath);
    case "delete-local": return action.record.localPath;
    case "delete-remote": return action.record.localPath;
    case "conflict": return toRelPath(root, action.conflict.localPath);
    default: return null;
  }
}

function actionLabel(type: SyncAction["type"]): string {
  switch (type) {
    case "move-local": return "Moving the local file";
    case "move-remote": return "Renaming on the server";
    case "delete-local": return "Removing the local file";
    case "delete-remote": return "Deleting on the server";
    case "conflict": return "Keeping both versions";
    default: return "Sync";
  }
}

/**
 * Helper: check if an error is a rate limit error.
 */
function isRateLimitError(err: unknown): err is RateLimitError {
  return err instanceof RateLimitError || (err instanceof Error && err.message === "RATE_LIMITED");
}

function getRetryAfterMs(err: unknown): number {
  if (err instanceof RateLimitError) return err.retryAfterMs;
  return 60_000;
}

/**
 * SyncEngine - bidirectional sync engine for dosya.dev.
 *
 * Supports five sync modes:
 *   two-way    - reconciler-based three-way diff (watcher + poller + reconciler)
 *   push       - upload local changes, delete remote on local delete
 *   push-safe  - upload only, never delete remote (backup mode)
 *   pull       - download remote changes, delete local on remote delete
 *   pull-safe  - download only, never delete local
 */
const SESSION_EXPIRED_MESSAGE = "Session expired. Please log in again.";
const DISABLED_ON_WEB_MESSAGE = "Sync was disabled from the web. Remove and re-add to resume.";

const INCOMPLETE_LISTING_MESSAGE =
  "Server listing was incomplete - skipping this sync cycle rather than treating missing files as deleted";

/** A truncated full listing: never reconciled, the cycle is retried later. */
class IncompleteListingError extends Error {
  constructor() {
    super(INCOMPLETE_LISTING_MESSAGE);
  }
}

/** How long a file is waited for that the server has no checksum of. After that it counts as another one. */
const WAIT_FOR_CHECKSUM_S = 24 * 60 * 60;

export class SyncEngine extends EventEmitter {
  private config: SyncConfig | null = null;
  private client: RemoteClient;
  private runtimes = new Map<string, PairRuntime>();
  private activeTransfers = new Set<ActiveTransfer>();
  private started = false;
  private conflicts = new ConflictStore();
  /** When each "pairId\0localPath" was last kept-both automatically. A path
   *  that comes straight back as a conflict is left for the user (see
   *  mayAutoKeepBoth) instead of being copied on every cycle. */
  private autoKeptBothAt = new Map<string, number>();
  /** A bulk resolve is running (one at a time). */
  private bulkResolving = false;

  /** Set when a platform switch has paused this surface (see setMaintenance).
   *  Cleared in clearOffline: the same recovery probe that proves the
   *  network is back also proves the switch is back on. */
  private maintenance = false;

  /** Paths recently written by download - watcher events for these are suppressed. */
  private recentDownloads = new Map<string, number>();

  /** Rolling log buffer (last 200 entries) - shown in the UI Activity tab. */
  private logs: import("./types").SyncLogEntry[] = [];
  private static readonly MAX_LOGS = 200;

  /** Limits concurrent uploads/downloads across all pairs. */
  private transferSemaphore: Semaphore;
  /** Live resource ceilings from main (resource-budget.ts). Starts from this machine's own facts. */
  /** Whether the app window is visible (the two-way safety walk waits while hidden). */
  private appVisible = true;
  protected budget: ResourceBudget = computeBudget({ totalMemBytes: totalmem(), cpuCount: cpus().length });

  /** Periodic timer to recover pairs stuck in SESSION_EXPIRED or RATE_LIMITED error. */
  private recoveryTimer: ReturnType<typeof setInterval> | null = null;

  /** Auto-resume timer for a timed ("snooze") pause. */
  private pauseResumeTimer: ReturnType<typeof setTimeout> | null = null;

  /** Periodic timer to evict stale entries from recentDownloads. */
  private recentDownloadsCleanupTimer: ReturnType<typeof setInterval> | null = null;

  /** Throttle emitStatus to avoid flooding IPC during large batch operations. */
  private statusTimer: ReturnType<typeof setTimeout> | null = null;
  private statusDirty = false;

  /**
   * Memoizes the per-pair queued-op count getStatus() reads (DSK-005): a
   * SQL COUNT(*) over the ops table, called at up to 2Hz per pair, only
   * while that pair is syncing - exactly when the queue is deepest. See
   * op-count-cache.ts.
   */
  private opCounts = createOpCountCache(2000);

  /** File IDs that need sync-flag set after a batch upload completes. */
  private pendingSyncFlagIds: string[] = [];

  /**
   * Serializes config-mutating operations (add/remove/update pair).
   * Each of those does load → check → save, and `this.config` is shared
   * instance state. Without this lock two concurrent calls both load the same
   * config, both pass the overlap check, and both push - which is how exact
   * duplicate pairs ended up persisted and syncing the same folder twice.
   */
  private configOp: Promise<unknown> = Promise.resolve();
  private withConfigLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.configOp.then(fn, fn);
    this.configOp = run.catch(() => {});
    return run;
  }

  /**
   * Serializes engine lifecycle (start/stop). Login/logout cookie events can
   * fire in quick succession; without this a stop() racing an in-flight
   * start() would leak timers the start sets after stop cleared them, and
   * stop's runtimes.clear() could wipe pairs a newer start just created -
   * leaving sync half-running while logged out.
   */
  private lifecycleOp: Promise<unknown> = Promise.resolve();
  private withLifecycleLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lifecycleOp.then(fn, fn);
    this.lifecycleOp = run.catch(() => {});
    return run;
  }

  /**
   * Concurrency for lightweight direct-to-R2 transfers (presigned URLs).
   * Derived from the user's maxConcurrentTransfers setting, bounded by the
   * client socket pool so surplus workers don't just spin, and capped so
   * memory stays predictable (each in-flight transfer ≈ one 64KB stream).
   * Size-agnostic form; the small-file upload loop calls
   * directConcurrencyFor per chunk to run tiny-file chunks deeper.
   */
  private directTransferConcurrency(): number {
    return directConcurrencyFor(this.transferLimit(), Number.POSITIVE_INFINITY);
  }

  /**
   * Transfers allowed at once: the user's setting, never above the resource
   * budget's ceiling. Every transfer path sizes itself from this (the
   * semaphore, the presigned worker pools, the large-file workers), so a
   * budget pushed under memory pressure narrows all of them together.
   */
  private transferLimit(): number {
    const user = this.config?.maxConcurrentTransfers || 3;
    const ceiling = this.budget.transferCeiling >= 1 ? Math.floor(this.budget.transferCeiling) : 1;
    return Math.max(1, Math.min(user, ceiling));
  }

  /**
   * Files (tracked + listed) a two-way full plan takes per window
   * (reconcileWindowed): the walk's and the planner's memory follow this,
   * not the tree. A tree within it is planned in one walk, as before.
   */
  private fullPlanWindow(): number {
    return FULL_PLAN_WINDOW[this.budget.tier];
  }

  /** The index reads a windowed full plan makes. */
  private windowIo(rt: PairRuntime): WindowedIo {
    const pairId = rt.pair.id;
    // "Does the old path still exist" is memoized for the whole walk.
    const seen = new Map<string, boolean>();
    return {
      renameCandidates: this.renameCandidatesFor(rt, seen),
      baseAtKey: (key) => this.index.listFilesAtPath(pairId, key),
      baseUnder: (dir) => this.index.listFilesUnder(pairId, dir),
      baseFoldersUnder: (dir) => this.index.listFoldersUnder(pairId, dir),
      basePathsUnder: (dir) => this.index.iterRelPathsUnder(pairId, dir),
      baseAtKeys: (keys) => this.index.listFilesAtPathKeys(pairId, keys),
      baseByIds: (ids) => this.index.getFilesByIds(pairId, ids),
    };
  }

  /**
   * Two-way rename detection for a plan (audit F2/F20): the reconciler hands
   * over the scan's files, keyed by pathKey; the untracked ones that may be a
   * tracked file at a new path get their hash, and the rows proven gone from
   * disk come back. Only two-way pairs move the server copy; the pull modes
   * would hash for a move their filter drops.
   */
  private renameCandidatesFor(rt: PairRuntime, seen: Map<string, boolean>): RenameCandidates | undefined {
    if (rt.pair.syncMode !== "two-way") return undefined;
    return (files) => this.markRenameCandidates(rt, files, seen, pathKey);
  }

  /** Concurrent whole-file hash reads, from the budget. */
  private hashConcurrency(): number {
    return Math.max(1, Math.floor(this.budget.hashConcurrency) || 1);
  }

  // ── Write-through persistence ─────────────────────────────────────
  //
  // Every mutation of a pair's base tree goes through one of these helpers:
  // they update the in-memory working copy AND the durable index together,
  // in one place. Before this, state lived only in RAM until a periodic
  // whole-blob save, so a crash lost up to 500 file operations - and the save
  // itself was the memory spike that made a 500K-file sync fatal
  // (2026-08-20 stress test).
  //
  // Phase 3 deletes the in-memory maps entirely and reads straight from the
  // index; these helpers are the seam that makes that a small change.

  /** The process-wide index. Lazily resolved so construction order is free. */
  private get index(): SyncIndex {
    const idx = openSyncIndex();
    // The connection is opened lazily (and reopened after a close), so the
    // budget's SQLite limits are applied the first time each one is seen.
    if (idx !== this.limitedIndex) {
      this.limitedIndex = idx;
      this.applyIndexLimits(idx);
    }
    return idx;
  }
  private limitedIndex: SyncIndex | null = null;

  private applyIndexLimits(idx: SyncIndex): void {
    try {
      idx.applyResourceLimits({ cacheKiB: this.budget.sqliteCacheKiB, mmapBytes: this.budget.sqliteMmapBytes });
    } catch (err) {
      // A connection that refuses a PRAGMA keeps SQLite's own defaults,
      // which are smaller than any budget; sync carries on.
      this.logSwallowed("apply SQLite limits", err);
    }
  }

  private putFile(rt: PairRuntime, record: SyncFileRecord): void {
    // A row rewritten at another path is a move, and a move changes the
    // file's ctime (the inode's link changed). The ctime a spread carried
    // over would then make the next scan hash every moved file once; unknown
    // costs nothing. A site with a fresh stat of the moved file writes it
    // again with the next upload or content check.
    if (record.localCtimeMs != null) {
      const was = this.index.getFileById(rt.pair.id, record.remoteId);
      if (was && was.localPath !== record.localPath) record = { ...record, localCtimeMs: undefined };
    }
    this.index.upsertFile(rt.pair.id, record);
  }

  private dropFile(rt: PairRuntime, remoteId: string): void {
    this.index.deleteFileById(rt.pair.id, remoteId);
  }

  private putFolder(rt: PairRuntime, record: SyncFolderRecord): void {
    this.index.upsertFolder(rt.pair.id, record);
  }

  private dropFolder(rt: PairRuntime, relPath: string): void {
    this.index.deleteFolder(rt.pair.id, relPath);
  }

  private putError(rt: PairRuntime, err: SyncFileError): void {
    this.index.upsertError(rt.pair.id, err);
  }

  /**
   * Remote names that differ only by letter case on a filesystem that folds
   * case. The reconciler already left them out of the plan; this makes them
   * visible. Permanent so the retry loop does not hammer a name that only a
   * rename on the web can fix.
   */
  private clearCaseCollisionErrors(rt: PairRuntime): void {
    for (const err of [...this.index.iterErrors(rt.pair.id)]) {
      if (isCaseCollisionError(err)) this.dropError(rt, err.filePath);
    }
  }

  private recordCaseCollisions(rt: PairRuntime, groups: { remoteId: string; relPath: string }[][]): void {
    for (const group of groups) {
      const names = group.map((g) => `"${g.relPath}"`).join(" and ");
      const message = `${names} differ only by letter case. This device cannot keep both, so neither is synced until one of them is renamed on the web.`;
      for (const g of group) {
        this.putError(rt, { filePath: g.relPath, error: message, retryCount: 0, lastAttemptAt: Date.now(), permanent: true, kind: "case-collision" });
      }
      this.log(rt.pair.id, message);
    }
  }

  /**
   * The deletion gate kept a cloud copy (neverMaterialisedLocally): say so
   * where the Sync page lists failed files, once. The row keeps the open
   * error's kind and last attempt time, so the gate's reason is unchanged
   * and the 7-day prune still retires it; with no open error the reason was
   * an adopted row, and "deletion-held" adds no protection of its own.
   */
  private recordDeletionNotSent(rt: PairRuntime, relPath: string, openErr: SyncFileError | undefined): void {
    if (openErr?.error === DELETION_NOT_SENT_MESSAGE) return;
    this.putError(rt, {
      filePath: relPath,
      error: DELETION_NOT_SENT_MESSAGE,
      retryCount: openErr?.retryCount ?? 0,
      lastAttemptAt: openErr?.lastAttemptAt ?? Date.now(),
      permanent: openErr?.permanent ?? false,
      ...(openErr ? (openErr.kind ? { kind: openErr.kind } : {}) : { kind: "deletion-held" as const }),
    });
    this.log(rt.pair.id, `Kept "${relPath}" on the server - it was never fully downloaded to this computer, so it was not deleted there`);
  }

  /** Drop ledger rows not attempted for 7 days (both modes, every pass). */
  private pruneStaleErrors(rt: PairRuntime): void {
    this.index.pruneErrors(rt.pair.id, Date.now() - ERROR_PRUNE_AGE_MS);
  }

  /**
   * An upload that failed and whose file was then deleted before any retry
   * succeeded has nothing left to retry: the path is gone from disk and no
   * base row says the server has it. Its ledger row used to stay until the
   * 7-day prune (F26). Only rows this app marked as a local-side failure are
   * considered: a failed download is expected to have no local file, and a
   * held deletion is kept on purpose, and a refused folder's row is what
   * forgetGoneFolders reads to clear the files waiting under it. At most
   * GONE_ERRORS_PER_PASS stats.
   */
  private async dropErrorsOfGonePaths(rt: PairRuntime): Promise<number> {
    const pairId = rt.pair.id;
    const candidates: string[] = [];
    for (const err of this.index.iterErrors(pairId)) {
      if (err.kind !== "upload" && err.kind !== "local" && err.kind !== "refusal") continue;
      if (err.error.startsWith(FOLDER_REFUSED)) continue;
      if (this.index.getFileByPath(pairId, err.filePath)) continue;
      candidates.push(err.filePath);
      if (candidates.length >= GONE_ERRORS_PER_PASS) break;
    }
    let dropped = 0;
    for (const relPath of candidates) {
      if (this.stopped) break;
      if (await this.statOrNull(join(rt.pair.localPath, relPath))) continue;
      this.dropError(rt, relPath);
      dropped++;
    }
    if (dropped) this.log(pairId, `Forgot ${dropped} failed upload${dropped === 1 ? "" : "s"} whose file no longer exists`);
    return dropped;
  }

  private dropError(rt: PairRuntime, relPath: string): void {
    this.index.clearError(rt.pair.id, relPath);
  }

  /**
   * A remote delete/move/rename the server refused, recorded where the Sync
   * page shows it. A 403 is permanent, the same classification uploads give
   * a "permission" message, so the executors skip the file until the user
   * retries instead of asking the server the same question every cycle.
   */
  private recordRemoteRefusal(rt: PairRuntime, relPath: string, what: string, err: any): void {
    const message: string = err?.message ?? String(err);
    const existing = this.index.getError(rt.pair.id, relPath);
    this.putError(rt, {
      filePath: relPath,
      error: `${what} refused by the server: ${message}`,
      retryCount: (existing?.retryCount ?? 0) + 1,
      lastAttemptAt: Date.now(),
      permanent: isPermissionRefusal(err) || isPermanentUploadError(message),
      kind: "refusal",
    });
    console.error(`[sync] ${what} refused for ${relPath}: ${message}`);
    this.log(rt.pair.id, `Could not ${what.toLowerCase()} "${relPath}" on the server: ${message}`);
  }

  /**
   * A file whose date moved but whose size did not (audit F21): hash it, and
   * when the bytes are the ones the base row knows, record the new date and
   * upload nothing. Two stats around the hash: a file edited while it was
   * read is not adopted (it is uploaded instead, as before). False only
   * sends the upload the planner used to send unconditionally.
   */
  private async adoptUnchangedDate(rt: PairRuntime, action: Extract<SyncAction, { type: "upload-update" }>, relPath: string): Promise<boolean> {
    const record = this.index.getFileById(rt.pair.id, action.existingRecord.remoteId) ?? action.existingRecord;
    if (!record.contentHash) return false;
    const before = await this.statOrNull(action.localPath);
    if (!before || before.size !== record.localSizeBytes) return false;
    const hash = await hashFile(longPath(action.localPath)).catch(() => undefined);
    if (!hash || hash !== record.contentHash) return false;
    const after = await this.statOrNull(action.localPath);
    if (!after || after.size !== before.size || after.mtimeMs !== before.mtimeMs) return false;
    this.putFile(rt, { ...record, localSizeBytes: after.size, localMtimeMs: after.mtimeMs, localCtimeMs: after.ctimeMs, onDisk: true, syncedAt: Date.now() });
    this.dropError(rt, relPath);
    this.log(rt.pair.id, `"${relPath}" has a new date but the same content - nothing to upload`);
    return true;
  }

  /**
   * After a batch delete the server accepted: drop exactly the rows it says
   * it trashed or already held in its trash, keep the rest. A kept row is one
   * the server skipped without refusing the batch - another member's file
   * under delete_own_files, or one it no longer knows - and dropping it would
   * make the cloud copy read as new on the next cycle and be re-uploaded, the
   * same un-delete a swallowed 403 produced. Each kept file is ledgered as
   * permanent so the Sync page shows it and the executors stop asking; the
   * user's Retry clears it.
   *
   * A file another device deleted first (already in the trash) is gone all
   * the same, so its row goes too, with no refusal: before (audit F24, fuzz
   * seed 4) every such file stayed on the Sync page as "refused" until the
   * user pressed Retry.
   */
  private reconcileBatchDelete(
    rt: PairRuntime,
    requested: { remoteId: string; localPath: string }[],
    result: { deleted: number; deletedIds: string[]; alreadyGoneIds?: string[] },
  ): void {
    const gone = new Set([...result.deletedIds, ...(result.alreadyGoneIds ?? [])]);
    for (const { remoteId, localPath } of requested) {
      if (gone.has(remoteId)) {
        this.dropFile(rt, remoteId);
        this.dropError(rt, localPath);
      } else {
        this.recordRemoteRefusal(rt, localPath, "Delete", new RemoteRefusedError("The server did not delete this file; it may belong to someone else or already be in the trash", 403));
      }
    }
  }

  /**
   * Per-pair brake between the scanner and the executors. The scanner can
   * enumerate far faster than the uplink can transfer, so without this the
   * ops table grows without bound while the first batch is still uploading.
   */
  private backpressures = new Map<string, Backpressure>();
  private backpressure(rt: PairRuntime): Backpressure {
    let bp = this.backpressures.get(rt.pair.id);
    if (!bp) {
      // The scanner stops enqueueing at the budget's high mark and resumes
      // once drained to its low mark; setResourceBudget moves both live.
      bp = new Backpressure({ high: this.budget.opsHighWater, low: this.budget.opsLowWater });
      this.backpressures.set(rt.pair.id, bp);
    }
    return bp;
  }

  /**
   * A read-only window over this pair's base tree, for the planner. Backed
   * straight by the index - no in-memory copy, which is what lets a plan be
   * made without holding the tree in RAM.
   */
  private baseViewFor(rt: PairRuntime): BaseView {
    const pairId = rt.pair.id;
    const idx = this.index;
    return {
      fileByPath: (key) => idx.getFileByPath(pairId, key),
      fileById: (remoteId) => idx.getFileById(pairId, remoteId),
      files: () => idx.iterFiles(pairId),
      folderByPath: (key) => idx.getFolder(pairId, key),
      folders: () => idx.iterFolders(pairId),
      filesByContent: (hash, size) => idx.findFilesByContentHash(pairId, hash, size),
      // What the deletion valve takes a share of.
      count: () => idx.countFiles(pairId) + this.countRenamedElsewhere(rt),
      clockSkewS: () => rt.poller?.clockSkewS ?? 0,
    };
  }

  /**
   * baseViewFor, with path lookups answered from rows already read for a
   * window (every row at each of its keys); other keys still go to the index.
   */
  private baseViewWithRows(rt: PairRuntime, rowsAt: Map<string, SyncFileRecord[]>): BaseView {
    const view = this.baseViewFor(rt);
    return {
      ...view,
      fileByPath: (key) => {
        const k = indexPathKey(key);
        return rowsAt.has(k) ? rowsAt.get(k)![0] : view.fileByPath(key);
      },
    };
  }

  private groupByKey(rows: SyncFileRecord[]): Map<string, SyncFileRecord[]> {
    const out = new Map<string, SyncFileRecord[]>();
    for (const r of rows) {
      const k = indexPathKey(r.localPath);
      const list = out.get(k);
      if (list) list.push(r); else out.set(k, [r]);
    }
    return out;
  }

  /** Update pair-level markers in both the working copy and the index. */
  private putPairMeta(rt: PairRuntime, meta: Partial<PairMeta>): void {
    // A completed full sync ends a reset pair's keep-both first sync.
    if (meta.lastFullSyncAt !== undefined) this.endFirstSyncKeepBoth(rt);
    if (meta.lastRemotePollAt !== undefined) rt.state.lastRemotePollAt = meta.lastRemotePollAt;
    if (meta.lastFullSyncAt !== undefined) rt.state.lastFullSyncAt = meta.lastFullSyncAt;
    if (meta.rootFolderCreated !== undefined) rt.state.rootFolderCreated = meta.rootFolderCreated;
    this.index.setPairMeta(rt.pair.id, meta);
  }

  /**
   * `env` supplies the three things the transport needs from its host: the
   * session cookie, the system proxy, and the dev flag. It defaults to the
   * Electron-backed implementation, so nothing changes today - but it is what
   * lets the engine eventually run somewhere Electron's APIs do not exist.
   */
  private env: EnvProvider;

  constructor(private apiBase: string, env: EnvProvider = createElectronEnv()) {
    super();
    this.env = env;
    // Point persistence at the host's data directory before anything opens a
    // file under it.
    if (env.userDataDir) setSyncDataDir(env.userDataDir);
    this.client = new RemoteClient(apiBase, env);
    // Read before every part, so a new setting or budget holds within one.
    this.client.partLimit = () => partConcurrencyFor(this.transferLimit());
    this.transferSemaphore = new Semaphore(this.transferLimit());
    // The process runs one engine; its deletion window starts with it (and a
    // second engine, as in tests, does not inherit another's history).
    localDeletionLedger.reset();
  }

  // ── Lifecycle ─────────────────────────────────────────────────────

  async start(): Promise<void> {
    return this.withLifecycleLock(() => this.startLocked());
  }

  private async startLocked(): Promise<void> {
    if (this.started) return;
    this.clearStartRetry();

    // One-way import of the pre-SQLite JSON state files. Runs once per
    // installation; a pair whose state cannot be read is reported loudly
    // rather than silently starting from an empty base tree (which would
    // re-derive - and in two-way mode, re-delete - everything).
    try {
      const migration = await migrateJsonStateIfNeeded(this.index, syncStateDir());
      if (migration.migrated.length > 0) {
        console.log(`[sync] Imported ${migration.migrated.length} pair state file(s) into the index.`);
      }
      for (const failure of migration.failed) {
        console.error(`[sync] State import FAILED for pair ${failure.pairId}: ${failure.error}. Its backup was kept as .corrupt.bak; this pair will re-scan from an empty base.`);
      }
    } catch (err: any) {
      console.error("[sync] State migration could not run:", err?.message ?? err);
    }

    // Load the config BEFORE the session check: getStatus() merges configured
    // pairs into the UI list, and a no-session boot must still show them
    // (the 2026-08-20 crash left an empty Sync tab that still refused
    // re-adding the folder because only the duplicate check saw the config).
    try {
      this.config = await loadConfig();
    } catch {
      // There are pairs, they just cannot be read (loadConfig said why).
      // Starting with none would drop what belongs to them.
      this.startRetryTimer = setTimeout(() => {
        this.start().catch((err) => console.error("[sync] Failed to start:", err));
      }, this.listRetryMs);
      return;
    }
    // Remote listings of pairs that no longer exist (an older build's
    // deletePair did not know the remote tables). A cache, so dropping is safe.
    try {
      this.index.pruneRemoteListings(this.config.pairs.map((p) => p.id));
    } catch (err) {
      console.error("[sync] Could not prune stale remote listings:", err);
    }

    // A timed pause ("snooze") persists its deadline. Expired while the app
    // was closed → clear it; still in the future → re-arm the auto-resume a
    // crash would otherwise have lost forever.
    if (this.config.pausedUntil) {
      if (this.config.pausedUntil <= Date.now()) {
        this.config.pausedGlobally = false;
        delete this.config.pausedUntil;
        await saveConfig(this.config);
      } else {
        const remaining = this.config.pausedUntil - Date.now();
        if (this.pauseResumeTimer) clearTimeout(this.pauseResumeTimer);
        this.pauseResumeTimer = setTimeout(() => {
          this.pauseResumeTimer = null;
          this.resumeAll().catch(() => {});
        }, remaining);
      }
    }

    // Don't start sync if user is not logged in.
    // The app should call start() again after login.
    // Cookie cache was cleared on the last stop(), so this read is fresh.
    const hasSession = await this.client.hasSession();
    if (!hasSession) {
      console.log("[sync] No session cookie found - sync engine will not start until login.");
      return;
    }

    this.started = true;
    this.transferSemaphore.updateMax(this.transferLimit());
    this.client.setBandwidthLimits(this.config.maxUploadBytesPerSec || 0, this.config.maxDownloadBytesPerSec || 0);

    // Detect account switch: fetch current user ID and compare to stored config.
    // If the user changed (logout → login with different account), all sync state
    // is stale and must be wiped to prevent cross-account data leakage.
    try {
      const currentUserId = await this.client.getCurrentUserId();
      if (currentUserId) {
        if (this.config.userId && this.config.userId !== currentUserId) {
          console.log(`[sync] Account switch detected (${this.config.userId} → ${currentUserId}). Wiping sync state.`);
          // Delete all pair state files
          for (const pair of this.config.pairs) {
            await deletePairState(pair.id);
          }
          // Reset config but keep structure, then fall through with the
          // emptied pair list: the engine must stay started so pairs the new
          // account adds can start immediately (startPair requires started).
          this.config.pairs = [];
          this.config.userId = currentUserId;
          await saveConfig(this.config);
        }
        // Store user ID if not set yet
        if (!this.config.userId) {
          this.config.userId = currentUserId;
          await saveConfig(this.config);
        }
      }
    } catch {
      // API call failed - continue with existing config (user might be offline)
    }

    // The recovery tick and the recentDownloads sweep only matter while a pair
    // runs; armIdleTimers starts them with the first runtime and stops them
    // with the last, so an engine with no pairs never wakes up on its own.
    this.armIdleTimers();

    // Completed ops are kept briefly so a resume can show what happened, then
    // dropped - without this the table grows forever.
    this.lastOpsSweepAt = 0;
    this.maybeSweepDoneOps();

    for (const pair of this.config.pairs) {
      // Anything left "running" belongs to a process that is gone. Return it
      // to the queue so a kill mid-sync resumes rather than rescanning.
      try {
        const requeued = this.index.resetRunningOps(pair.id, Date.now());
        if (requeued > 0) {
          console.log(`[sync] Resuming ${requeued} interrupted operation(s) for pair ${pair.id}.`);
        }
      } catch (err: any) {
        console.error("[sync] Could not requeue interrupted ops:", err?.message ?? err);
      }
      if (pair.enabled && !this.config.pausedGlobally) {
        // Per-pair guard: one pair failing to start must not strand every
        // pair after it in the list with no runtime and no error surfaced.
        try {
          await this.startPair(pair);
        } catch (err: any) {
          console.error(`[sync] startPair failed for ${pair.id} (${pair.localPath}):`, err?.message ?? err);
        }
      }
    }
    this.emitStatus();
  }

  async stop(): Promise<void> {
    return this.withLifecycleLock(() => this.stopLocked());
  }

  /** The next try of a start that could not read the pair list. */
  private startRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private listRetryMs = SESSION_RECOVERY_MS;

  private clearStartRetry(): void {
    if (this.startRetryTimer) clearTimeout(this.startRetryTimer);
    this.startRetryTimer = null;
  }

  private async stopLocked(): Promise<void> {
    this.started = false;
    this.clearStartRetry();
    // Drop the cached session cookie so hasSession() doesn't report a stale
    // positive right after logout (the cache only stores present cookies).
    this.client.clearCookieCache();
    if (this.recoveryTimer) {
      clearInterval(this.recoveryTimer);
      this.recoveryTimer = null;
    }
    if (this.pauseResumeTimer) {
      clearTimeout(this.pauseResumeTimer);
      this.pauseResumeTimer = null;
    }
    if (this.recentDownloadsCleanupTimer) {
      clearInterval(this.recentDownloadsCleanupTimer);
      this.recentDownloadsCleanupTimer = null;
    }
    if (this.statusTimer) {
      clearTimeout(this.statusTimer);
      this.statusTimer = null;
      this.statusDirty = false;
    }

    // Release every brake first: a scanner waiting on a queue nothing will
    // drain would hold the shutdown open until its timeout.
    for (const bp of this.backpressures.values()) bp.release();
    this.backpressures.clear();

    // Phase 1: Signal all pairs to stop. In-flight workers check rt.status
    // and this.stopped - both must be set before we do anything destructive,
    // and (now that watcher.stop() awaits chokidar's close) BEFORE the await
    // below too: that await yields the event loop, and anything that runs in
    // that gap must already see "paused".
    for (const [, rt] of this.runtimes) {
      rt.status = "paused";
      rt.syncing = false;
      rt.watcher?.removeAllListeners();
      await rt.watcher?.stop();
      rt.poller?.removeAllListeners();
      rt.poller?.stop();
      if (rt.rateLimitResumeTimer) clearTimeout(rt.rateLimitResumeTimer);
      this.clearRetry(rt);
      if (rt.rescanTimer) { clearInterval(rt.rescanTimer); rt.rescanTimer = null; }
    }

    // Phase 2: Let the event loop tick so in-flight workers see the paused
    // status and bail out before we clear runtimes.
    await new Promise<void>(r => setTimeout(r, 100));

    // Every mutation is written through to the index as it happens, with one
    // exception: downloads that landed in the current slice of a download
    // phase (at most LANDED_FLUSH_RECORDS rows, see noteLanded) wait for
    // their directory fsync. Flush those now, or the next cycle would meet
    // each of those files with no history and raise a conflict for it.
    for (const rt of this.runtimes.values()) {
      for (const batch of rt.pendingLanded ?? []) {
        try {
          await this.flushLanded(rt, batch);
        } catch (err) {
          this.logSwallowed("stop: flush landed downloads", err);
        }
      }
    }
    for (const rt of this.runtimes.values()) {
      rt.releaseFolderAccess?.();
      rt.releaseFolderAccess = null;
    }
    this.runtimes.clear();
    this.activeTransfers.clear();
    this.conflicts.clear();
    this.pendingSyncFlagIds = [];
    this.recentDownloads.clear();
    this.blockQueue.clear();
    this.opCounts.clear();
    try { this.emitStatus(); } catch {}
  }

  /** Check if engine is stopped. In-flight operations should bail out when true. */
  private get stopped(): boolean {
    return !this.started;
  }

  /** False once the engine stopped or the pair was removed or started anew. */
  private isCurrent(rt: PairRuntime): boolean {
    return !this.stopped && this.runtimes.get(rt.pair.id) === rt;
  }

  // ── Session & rate-limit recovery ────────────────────────────────

  /** Start the 30s recovery tick and the 5-minute recentDownloads sweep while
   *  at least one pair runtime exists; stop both when the last one goes. */
  private armIdleTimers(): void {
    const want = this.started && this.runtimes.size > 0;
    if (want && !this.recoveryTimer) {
      this.recoveryTimer = setInterval(() => this.checkRecovery(), SESSION_RECOVERY_MS);
    }
    if (want && !this.recentDownloadsCleanupTimer) {
      this.recentDownloadsCleanupTimer = setInterval(() => {
        const now = Date.now();
        for (const [path, ts] of this.recentDownloads) {
          if (now - ts > RECENT_DOWNLOAD_TTL_MS) this.recentDownloads.delete(path);
        }
      }, 5 * 60 * 1000);
    }
    if (!want) {
      if (this.recoveryTimer) {
        clearInterval(this.recoveryTimer);
        this.recoveryTimer = null;
      }
      if (this.recentDownloadsCleanupTimer) {
        clearInterval(this.recentDownloadsCleanupTimer);
        this.recentDownloadsCleanupTimer = null;
      }
    }
  }

  private async checkRecovery(): Promise<void> {
    for (const [pairId, rt] of this.runtimes) {
      // Stall watchdog: a pair that's been syncing without any forward progress
      // for a while is either on a genuinely slow operation or wedged. Either
      // way, say so in the Activity log instead of showing a silent spinner -
      // this is what turns "it just sat at Starting initial sync" from a
      // mystery into a visible, timestamped signal.
      // 90s meant a wedged pair looked frozen for a minute and a half before
      // anything was said. This check runs on the 30s recovery tick, so a 30s
      // threshold surfaces it on the first or second tick instead.
      const STALL_MS = 30_000;
      if (rt.syncing && rt.lastProgressAt && Date.now() - rt.lastProgressAt > STALL_MS) {
        const secs = Math.round((Date.now() - (rt.syncStartedAt || rt.lastProgressAt)) / 1000);
        this.log(pairId, `Still working: ${rt.statusText || "syncing"} - ${secs}s elapsed, no new progress yet`);
        rt.lastProgressAt = Date.now(); // reset so we log at most once per interval
      }

      // Recover from session expiry, and from a plain network failure. Losing
      // wifi mid-sync used to park the pair in `error` until the user
      // restarted the app - the single most common failure there is also the
      // one that needed manual intervention.
      const expired = rt.status === "error" && rt.errorMessage === SESSION_EXPIRED_MESSAGE;
      const offline = rt.status === "offline" || (rt.status === "error" && isNetworkErrorMessage(rt.errorMessage));
      if (!expired && !offline) continue;
      const parkedAs = rt.status;
      try {
        if (expired) this.client.clearCookieCache();
        await this.client.getWorkspaceRegion(rt.pair.workspaceId);
      } catch {
        continue; // Still expired or offline - try again next interval
      }
      // Paused, removed or already back while the server was being asked.
      if (!this.isCurrent(rt) || rt.status !== parkedAs) continue;
      if (expired) console.log("[sync] Session recovered for pair:", pairId);
      else this.log(pairId, "Connection restored - resuming sync");
      this.resumeAfterRecovery(pairId, rt);
      // Note: rate-limited and failed pairs are recovered via their own
      // setTimeout timers, not via this periodic check. This ensures exact
      // Retry-After timing.
    }
  }

  /** Tell the user about files the scanner left out for exceeding the size
   *  ceiling. Named in the Activity log so they know exactly which ones. */
  private reportSkippedTooLarge(rt: PairRuntime, relPaths: string[]): void {
    if (relPaths.length === 0) return;
    const shown = relPaths.slice(0, 5);
    for (const p of shown) this.log(rt.pair.id, `Skipped "${p}" - too large to sync`);
    if (relPaths.length > shown.length) {
      this.log(rt.pair.id, `...and ${relPaths.length - shown.length} more file(s) skipped for size`);
    }
    this.addNotice(rt, "files-skipped",
      `${relPaths.length} file${relPaths.length === 1 ? " is" : "s are"} too large to sync and ${relPaths.length === 1 ? "was" : "were"} skipped. See Activity for the list.`);
  }

  /**
   * Remote files left out of this cycle because their folder is not in the
   * snapshot (remote-paths.ts). Recorded as retryable ledger rows so the
   * Sync page can show them; they used to be downloaded to the sync root.
   */
  private recordUnknownParents(rt: PairRuntime, files: RemoteFileInfo[]): void {
    if (files.length === 0) return;
    const now = Date.now();
    for (const f of files) this.putError(rt, unknownParentError(f, now));
    const shown = files.slice(0, 3).map((f) => `"${f.name}"`).join(", ");
    this.log(rt.pair.id, `${files.length} file${files.length === 1 ? "" : "s"} waiting for a folder the server has not listed yet (${shown}${files.length > 3 ? ", ..." : ""}) - will retry next cycle`);
    this.emitStatus();
  }

  /** The unknown-parent rows describe ONE snapshot; drop them before the next. */
  private clearUnknownParentErrors(rt: PairRuntime): void {
    for (const err of [...this.index.iterErrors(rt.pair.id)]) {
      if (isUnknownParentError(err)) this.dropError(rt, err.filePath);
    }
  }

  /**
   * The pair cannot reach the server.
   *
   * `offline` has been in SyncPairStatus from the start and nothing ever
   * assigned it: the poller's error handler recognised session expiry and
   * rate limits and dropped everything else, so a machine with no network and
   * no local changes sat at `idle` reporting "Synced" while the poller backed
   * off in silence. Recovery is the same 30s loop that already retried
   * network-parked pairs (checkRecovery), plus the OS "we are online again"
   * signal.
   */
  private setOffline(rt: PairRuntime): void {
    if (this.stopped || isParked(rt)) return;
    if (rt.status === "offline") return; // already said so - don't churn the log
    rt.status = "offline";
    rt.errorMessage = OFFLINE_MESSAGE;
    this.log(rt.pair.id, "Lost the connection to dosya.dev - sync will resume by itself when it is back");
    this.emitStatus();
  }

  /**
   * A pair is leaving "offline" - whatever paused it (a real network outage
   * or a platform switch) is over. Resets it to a working baseline and clears
   * the engine-level maintenance flag.
   *
   * Round 3 fix: `this.maintenance` used to be cleared only inside
   * clearOffline, but the DOMINANT recovery path - checkRecovery's periodic
   * getWorkspaceRegion() probe - calls resumeAfterRecovery directly and never
   * went through clearOffline, so the tray's "Sync paused - maintenance"
   * could stay stuck until the app restarted even though the pair itself had
   * plainly recovered. Both paths now go through here.
   */
  private leaveOffline(rt: PairRuntime): void {
    this.letGo(rt);
    this.maintenance = false;
    this.emitStatus();
  }

  /** A successful round trip proves the connection is back. */
  private clearOffline(rt: PairRuntime): void {
    if (rt.status !== "offline") return;
    this.log(rt.pair.id, "Connection restored");
    this.leaveOffline(rt);
  }

  /**
   * A platform switch has paused this surface. Reuses the offline pause and
   * its recovery loop rather than inventing a new state: the next successful
   * getWorkspaceRegion() probe (checkRecovery, or a snapshot arriving) calls
   * clearOffline exactly as it would for a real network outage, and that is
   * also where the maintenance flag is cleared.
   */
  private setMaintenance(rt: PairRuntime, message: string): void {
    if (this.stopped || isParked(rt)) return;
    const errorMessage = `Paused for maintenance: ${message}`;
    // Already said so - don't churn the log or re-emit on every failed poll
    // during the maintenance window (mirrors setOffline's own guard above).
    if (rt.status === "offline" && this.maintenance && rt.errorMessage === errorMessage) return;
    rt.status = "offline"; // reuses the recovery loop: a successful probe clears it
    rt.errorMessage = errorMessage;
    this.maintenance = true;
    this.log(rt.pair.id, `dosya.dev is paused for maintenance - sync will resume by itself (${message})`);
    this.emitStatus();
  }

  /** Tell the user about deletions the safety valve withheld this cycle. */
  private reportSuppressedDeletions(rt: PairRuntime, count: number, reason: SuppressionReason): void {
    if (count <= 0) return;
    this.addNotice(rt, "deletions-held", deletionSuppressedNotice(count, reason));
  }

  /** Raise (or update) a non-fatal notice on a pair and push it to the UI. */
  private addNotice(rt: PairRuntime, kind: SyncNotice["kind"], message: string): void {
    const existing = rt.notices.get(kind);
    if (existing?.message === message) return; // nothing changed - don't churn the UI
    rt.notices.set(kind, { kind, message });
    this.emitStatus();
  }

  /** Put a pair that recovered from an error back to work. Distinct from the
   *  public resumePair(), which un-pauses a user-paused pair. */
  private resumeAfterRecovery(pairId: string, rt: PairRuntime): void {
    this.leaveOffline(rt); // also clears the engine-level maintenance flag
    this.ensureLive(rt);
    this.catchUpAfterGap(rt);
  }

  /**
   * Watch and poll, for a pair that should be doing both. How its last run
   * ended does not matter: the next change has to be noticed either way. Only
   * a parked or signed-out pair stays quiet, and whatever ends that state
   * comes back here. Does nothing for a part that is running already.
   */
  private ensureLive(rt: PairRuntime): void {
    if (!this.isCurrent(rt) || isParked(rt) || waitsForTheUser(rt)) return;
    try {
      rt.watcher?.start();
    } catch (err) {
      this.logSwallowed("start watching", err); // no folder there; the next run says so
    }
    rt.poller?.start();
  }

  /**
   * Whatever held the pair is over. A run from before may still be finishing a
   * transfer: `syncing` belongs to that run alone and is never reset for it, or
   * a second one starts beside it and sends or fetches the same files.
   */
  private letGo(rt: PairRuntime): void {
    rt.status = rt.syncing ? "syncing" : "idle";
    rt.errorMessage = null;
  }

  // ── The end of a run ──────────────────────────────────────────────

  /**
   * The last thing a run does, however it went. It is still called "syncing"
   * here when it gave up over a pause that ended before it did.
   */
  private endRun(rt: PairRuntime): void {
    rt.syncing = false;
    if (rt.status === "syncing") rt.status = "idle";
    // A run that ended leaves no "Downloading N files..." behind (F3). A
    // rate-limited pair keeps its text: the resume shows what it was doing.
    if ((rt.status as SyncPairStatus) !== "rate-limited") rt.statusText = "";
    this.emitStatus();
  }

  /**
   * A run came through. Idle again, unless something decided about the pair
   * while it ran: a poll that met a rate limit, an expired session or a lost
   * connection. Those states have a way out of their own, and calling them
   * idle here used to close it.
   */
  private finishRun(rt: PairRuntime): void {
    if (rt.status !== "syncing") return;
    rt.status = "idle";
    rt.errorMessage = null;
    if (rt.retries === undefined) return;
    this.clearRetry(rt);
    this.ensureLive(rt); // the run that failed before may have stopped the watcher
  }

  /** A run failed: the pair waits for a sign-in, for the server or for another try. */
  private failRun(rt: PairRuntime, err: any): void {
    if (err.message === "SESSION_EXPIRED") {
      this.sessionExpired(rt);
      return;
    }
    if (isRateLimitError(err)) {
      this.pauseForRateLimit(rt, getRetryAfterMs(err)).catch((e) => this.logSwallowed("pauseForRateLimit", e));
      return;
    }
    if (err instanceof MaintenanceError) {
      this.setMaintenance(rt, err.message);
      return;
    }
    if (isOfflineError(err)) {
      this.setOffline(rt);
      return;
    }
    this.setError(rt, err.message);
    // A watcher does not come back with its folder; it is opened anew then.
    if (err instanceof SyncRootUnavailableError) void rt.watcher?.stop();
    this.retryLater(rt);
  }

  /**
   * The server could not be asked for changes, for another reason than the
   * connection. Once is nothing. When it keeps happening the pair must not say
   * it is in sync: nobody knows. The poller goes on asking, and the first
   * answer starts a run that clears this.
   */
  private pollFailed(rt: PairRuntime, err: Error): void {
    const message = `Could not check the server for changes: ${err.message}`;
    this.log(rt.pair.id, message);
    if (!rt.poller?.keepsFailing || rt.syncing || rt.status !== "idle") return;
    this.setError(rt, message);
    this.emitStatus();
  }

  /**
   * Try a pair again by itself after a run that failed for a reason of its own
   * (a full disk, a folder that is gone, a server error). Nothing else starts
   * a run until something changes, and the cause is often over before that.
   * Download-only pairs have the next poll for it (see handleRemoteChanges).
   */
  private retryLater(rt: PairRuntime): void {
    if (!this.isCurrent(rt) || rt.status !== "error" || waitsForTheUser(rt) || rt.retryTimer) return;
    if (rt.poller && isDownloadOnly(rt.pair)) return;
    rt.retries ??= 0;
    rt.retryTimer = setTimeout(() => {
      rt.retryTimer = null;
      this.tryAgain(rt).catch((e) => this.logSwallowed("tryAgain", e));
    }, this.failedRunPause(rt.retries));
  }

  /** The pause before the next attempt; a field, so a test need not wait for it. */
  private failedRunPause = failedRunPauseMs;

  private async tryAgain(rt: PairRuntime): Promise<void> {
    const stillFailed = (): boolean => this.isCurrent(rt) && rt.status === "error" && !waitsForTheUser(rt) && !rt.syncing;
    if (!stillFailed()) return;
    const missing = await syncRootProblem(rt.pair.localPath);
    if (!stillFailed()) return;
    if (missing) {
      this.retryLater(rt); // no attempt without the folder, so the pause does not grow
      return;
    }
    rt.retries = (rt.retries ?? 0) + 1;
    if (neverStarted(rt)) {
      await this.reopenPair(rt);
      return;
    }
    this.ensureLive(rt);
    this.catchUpAfterGap(rt);
  }

  private clearRetry(rt: PairRuntime): void {
    if (rt.retryTimer) clearTimeout(rt.retryTimer);
    rt.retryTimer = null;
    rt.retries = undefined;
  }

  /**
   * After a stretch nobody watched (recovery, rate-limit expiry, resume):
   * two-way plans one full walk through the poller, as "Sync now" does.
   * It used to run push's scan-and-upload first and then that walk too,
   * two passes over the tree. Push modes rescan as before. A download-only
   * pair is handed its listing again: one that arrived while the pair was
   * parked was dropped, and an idle poller does not send it twice.
   */
  private catchUpAfterGap(rt: PairRuntime): void {
    if (isDownloadOnly(rt.pair)) rt.poller?.triggerNow();
    else this.lookAtEverything(rt);
  }

  /**
   * Look at both sides from scratch: a full walk for two-way, the scan for
   * the upload modes, the whole listing for the download modes. Those must
   * never get the scan. On an empty index it takes every listed file for one
   * that is here, and no pass would download them after that.
   */
  private lookAtEverything(rt: PairRuntime): void {
    const pull = isDownloadOnly(rt.pair);
    if (pull) rt.pullAll = true;
    else rt.localDirty = true;
    if (isParked(rt)) return; // what ends that state starts a run of its own
    if (neverStarted(rt)) {
      this.tryAgain(rt).catch((e) => this.logSwallowed("tryAgain", e));
    } else if (pull) {
      this.pullEverything(rt).catch((e) => this.logSwallowed("pullEverything", e));
    } else if (rt.pair.syncMode === "two-way" && rt.poller) {
      rt.poller.triggerNow();
    } else {
      this.runInitialScan(rt.pair.id);
    }
  }

  private async pullEverything(rt: PairRuntime): Promise<void> {
    if (!(await this.syncStillEnabled(rt)) || !this.isCurrent(rt) || isParked(rt)) return;
    rt.poller?.start(); // it was stopped if sync had been switched off on the web
    rt.poller?.triggerNow();
  }

  /**
   * Run a recovery pass immediately instead of waiting out the 30s timer.
   * Called when the OS tells us connectivity came back or the machine woke -
   * the moments when a parked pair is most likely to succeed.
   */
  notifyNetworkOnline(): void {
    // The system/corporate proxy decision is cached per origin (DSK-012).
    // This method's only two callers are powerMonitor's "resume" and the
    // renderer's "online" DOM event forwarded over IPC - i.e. reconnect
    // after an outage and wake-from-sleep. That does NOT cover every proxy-
    // relevant network change (e.g. moving between an on-prem network and a
    // VPN without ever dropping connectivity never fires either signal, and
    // "online" additionally needs a live renderer window). Clearing here is
    // a freebie for the cases this method already runs for, not a general
    // network-change detector; anything else rides out the cache's own
    // 60s TTL.
    this.client.clearProxyCache();
    if (this.stopped) return;
    void this.checkRecovery();
  }

  /**
   * A new session cookie replaced the old one while the engine was running.
   * A server-side revocation never REMOVES the cookie - the requests just
   * start failing - so re-login arrives as an overwrite, with no stop/start
   * cycle. Drop the client's cached cookie so the next request reads the
   * fresh one instead of riding out the 60s cache TTL, then probe errored
   * pairs now instead of waiting for the 30s recovery timer: the user is
   * looking at a signed-in app while their pairs still say "Session
   * expired. Please log in again."
   */
  notifySessionRefreshed(): void {
    this.client.clearCookieCache();
    if (this.stopped) return;
    void this.checkRecovery();
  }

  /**
   * Log and swallow a rejection from a fire-and-forget async call (the
   * caller uses `.catch(err => this.logSwallowed(label, err))`, not
   * `void`). `pauseForRateLimit` and `holdPendingDeletion` became async
   * so they could await `watcher.stop()` closing chokidar's fds, and every
   * one of their callers fires them as a floating promise - but a floating
   * promise that REJECTS is an `unhandledRejection`, and
   * src/engine/main.ts turns any of those into `process.exit(1)`. A close
   * failure (most likely right after the EMFILE path, exactly where an fs
   * call is most prone to fail) must end up here, not take the process
   * down.
   */
  private logSwallowed(label: string, err: unknown): void {
    console.error(`[sync] ${label} failed:`, (err as { message?: string })?.message ?? err);
  }

  // ── Rate limit handling helpers ──────────────────────────────────

  /**
   * Pause a pair due to rate limiting and schedule automatic resume.
   * The pair's watcher and poller are stopped to prevent further requests.
   */
  private async pauseForRateLimit(rt: PairRuntime, retryAfterMs: number): Promise<void> {
    // The answer to a request from before the pair was paused, or held for a
    // decision, must not end either: this pause ends by itself.
    if (!this.isCurrent(rt) || (isParked(rt) && rt.status !== "rate-limited")) return;
    // Clear any existing rate limit timer
    if (rt.rateLimitResumeTimer) clearTimeout(rt.rateLimitResumeTimer);

    const resumeInSec = Math.ceil(retryAfterMs / 1000);
    rt.status = "rate-limited";
    rt.errorMessage = `Rate limit reached. Resuming in ${resumeInSec}s.`;
    // Stopping the watcher drops its debounced events and nothing watches
    // until the resume: the first two-way plan after it walks the tree.
    // (Push modes rescan on resume below.)
    rt.localDirty = true;
    rt.poller?.stop();
    this.emitStatus();
    console.log(`[sync] Pair ${rt.pair.id} rate-limited. Will resume in ${resumeInSec}s`);

    // Schedule automatic resume
    rt.rateLimitResumeTimer = setTimeout(() => {
      rt.rateLimitResumeTimer = null;
      if (!this.isCurrent(rt) || rt.status !== "rate-limited") return; // was manually resumed/stopped
      console.log(`[sync] Pair ${rt.pair.id} rate limit expired, resuming`);
      this.letGo(rt);
      this.ensureLive(rt);
      this.emitStatus();
      this.catchUpAfterGap(rt);
    }, retryAfterMs + 1000); // +1s buffer
    await this.closeWatcher(rt, "rate-limited");
  }

  /**
   * Close the watcher of a pair that was just parked. Everything else is
   * stopped before this: closing takes a while in a large tree, and a pair can
   * go on in the meantime. Its start() was refused then, so it is asked again.
   */
  private async closeWatcher(rt: PairRuntime, parkedAs: SyncPairStatus): Promise<void> {
    await rt.watcher?.stop();
    if (rt.status !== parkedAs) this.ensureLive(rt);
  }

  // ── Error helpers ──────────────────────────────────────────────────

  /**
   * Set a pair to error state, but only if it wasn't intentionally paused or stopped.
   * When the user pauses mid-sync, in-flight operations fail - those errors should
   * be silently discarded, not shown as sync failures.
   */
  /** The server answered 401. Park the pair like any other error, and
   *  raise `session-expired` ONCE so main/index.ts can tell the window -
   *  before this, the renderer stayed signed in on a revoked session until
   *  the next app launch. Repeat reports from the poller, the reconcile and
   *  the transfer paths all land here and stay quiet after the first. */
  private sessionExpired(rt: PairRuntime): void {
    const already = rt.status === "error" && rt.errorMessage === SESSION_EXPIRED_MESSAGE;
    this.setError(rt, SESSION_EXPIRED_MESSAGE);
    if (!already && rt.errorMessage === SESSION_EXPIRED_MESSAGE) this.emit("session-expired");
  }

  private setError(rt: PairRuntime, message: string): void {
    if (this.stopped || isParked(rt)) return;
    // A connectivity failure is not a fault of this pair's: it has its own
    // status, its own message, and a recovery loop that retries it.
    if (isNetworkErrorMessage(message)) {
      this.setOffline(rt);
      return;
    }
    rt.status = "error";
    rt.errorMessage = message;
  }

  // ── Progress reporting (visibility for long/silent phases) ─────────

  /** Mark the start of a sync cycle so elapsed time and the stall watchdog
   *  have a baseline. Called from every entry point that sets syncing = true. */
  private beginSyncCycle(rt: PairRuntime): void {
    const now = Date.now();
    rt.syncStartedAt = now;
    rt.lastProgressAt = now;
    rt.lastProgressLogAt = now;
    rt.refusedFolders = new Set();
  }

  /** Record forward progress. Updates the watchdog timestamp and, throttled,
   *  emits a human-readable line to the Activity log so long prep phases
   *  (remote snapshot fetch, local scan) aren't a silent black box. */
  private markProgress(rt: PairRuntime, logMessage?: string, throttleMs = 3000): void {
    const now = Date.now();
    rt.lastProgressAt = now;
    if (logMessage && now - rt.lastProgressLogAt >= throttleMs) {
      rt.lastProgressLogAt = now;
      this.log(rt.pair.id, logMessage);
    }
  }

  // ── Local removal (trash first) ───────────────────────────────────

  /**
   * Remove a local file the plan says is gone on the server. The OS trash
   * first so a wrong decision is recoverable; when the trash refuses, the
   * sync root's own trash folder (SYNC_TRASH_DIR) - never a permanent unlink,
   * see deletion-guard.ts removeLocalFile for why. The trash call is the
   * env's (shell.trashItem in-process, a host RPC in the utility process).
   */
  private async removeLocalFile(rt: PairRuntime, absPath: string): Promise<"trashed" | "quarantined" | "missing"> {
    const relPath = toRelPath(rt.pair.localPath, absPath);
    const safePath = await prepareSafeSyncPath(rt.pair.localPath, relPath, {
      kind: "file", createParents: false, allowMissingParents: true,
    });
    if (safePath === null) return "missing";
    const how = await removeLocalFile(safePath, {
      trash: (p) => this.env.trashItem(p),
      quarantine: (p) => this.quarantineLocalFile(rt, p, relPath),
    });
    if (how === "quarantined") {
      this.addNotice(rt, "sync-trash",
        `Files removed from the cloud could not go to this computer's trash, so they were moved to the "${SYNC_TRASH_DIR}" folder inside this sync folder. Delete them from there once you are sure.`);
      this.log(rt.pair.id, `Moved "${relPath}" to ${SYNC_TRASH_DIR} (the system trash refused it)`);
    }
    return how;
  }

  /**
   * Look at a tracked file right before a server deletion removes it. The
   * path is resolved through the same safety check removal uses first, so a
   * path that crosses a symlink is refused (and ledgered) before anything is
   * read through it; then the file is compared with its record.
   */
  /**
   * Whether nothing is at this path any more, asked right before a server
   * delete. Only a clean ENOENT / ENOTDIR counts as gone (unreadable is
   * not), plus a symlink, which the scanner never syncs either, so the
   * plan and this check agree and the same delete is not re-planned forever.
   */
  private async provenAbsent(rt: PairRuntime, relPath: string): Promise<boolean> {
    return lstat(longPath(join(rt.pair.localPath, relPath))).then(
      (s) => s.isSymbolicLink(),
      (err: NodeJS.ErrnoException) => err?.code === "ENOENT" || err?.code === "ENOTDIR",
    );
  }

  /**
   * Whether iCloud took the file, or the document folder it is in, off this
   * disk. It left a stand-in, and the file comes back when it is opened.
   */
  private async isInIcloud(rt: PairRuntime, relPath: string): Promise<boolean> {
    let dir = rt.pair.localPath;
    for (const seg of relPath.split("/").filter(Boolean)) {
      if (await lstat(longPath(join(dir, icloudStandInName(seg)))).then((s) => s.isFile(), () => false)) return true;
      dir = join(dir, seg);
    }
    return false;
  }

  /**
   * Whether the path, or a folder on the way down to it from the root, is
   * a symlink. A missing segment answers false: the caller's own stat
   * reports that.
   */
  private async crossesSymlink(root: string, relPath: string): Promise<boolean> {
    let cur = root;
    for (const seg of relPath.split("/").filter(Boolean)) {
      cur = join(cur, seg);
      const st = await lstat(longPath(cur)).catch(() => null);
      if (!st) return false;
      if (st.isSymbolicLink()) return true;
    }
    return false;
  }

  /** How long a batch with deletions waits before re-checking them. Tests shorten it. */
  private unlinkSettleMs = 1500;

  /**
   * The spelling the disk holds for a path, segment by segment (a case-
   * folding disk answers stat for any spelling). null when a segment is
   * not found or a directory cannot be listed.
   */
  private async diskSpelling(root: string, relPath: string): Promise<string | null> {
    let dir = root;
    const out: string[] = [];
    for (const seg of relPath.split("/").filter(Boolean)) {
      const names = await readdir(longPath(dir)).catch(() => null);
      if (!names) return null;
      const want = pathKey(seg);
      const exact = names.find((n) => n === seg) ?? names.find((n) => pathKey(n) === want);
      if (exact === undefined) return null;
      out.push(exact);
      dir = join(dir, exact);
    }
    return out.join("/");
  }

  /**
   * A watcher unlink whose path is still there under another spelling of
   * its NAME (Foo.txt -> foo.txt on a case-folding disk): rename the server
   * copy and move the record, never delete. Returns true when it handled
   * the path. A spelling change in a parent folder is one folder on this
   * disk; the file itself needs nothing and is left to the change path.
   */
  private async applyCaseOnlyRename(rt: PairRuntime, relPath: string): Promise<boolean> {
    if (!FOLDS_CASE) return false;
    const found = this.lookupByPath(rt, relPath);
    if (!found) return false;
    const onDisk = await this.diskSpelling(rt.pair.localPath, relPath);
    if (!onDisk || onDisk === found.record.localPath) return false;
    const parentOf = (p: string): string => p.slice(0, Math.max(0, p.lastIndexOf("/")));
    const newName = onDisk.split("/").pop()!;
    const oldName = found.record.localPath.split("/").pop()!;
    if (newName === oldName || parentOf(onDisk) !== parentOf(found.record.localPath)) return false;
    if (this.index.getError(rt.pair.id, onDisk)?.permanent) return true;
    try {
      await this.client.renameFile(found.remoteId, newName);
    } catch (err: any) {
      if (err?.message === "SESSION_EXPIRED" || isRateLimitError(err)) throw err;
      this.recordRemoteRefusal(rt, onDisk, "Rename", err);
      return true;
    }
    await this.recordRenamedRecord(rt, found.record, onDisk, newName, found.record.remoteFolderId);
    this.dropError(rt, found.record.localPath);
    this.log(rt.pair.id, `Renamed "${found.record.localPath}" to "${onDisk}" on the server`);
    return true;
  }

  private async checkBeforeLocalDelete(
    rt: PairRuntime, record: SyncFileRecord,
  ): Promise<"missing" | "unchanged" | "changed" | "unreadable" | "unsafe"> {
    let safePath: string | null;
    try {
      safePath = await prepareSafeSyncPath(rt.pair.localPath, record.localPath, {
        kind: "file", createParents: false, allowMissingParents: true,
      });
    } catch (error) {
      this.recordLocalDeletionFailure(rt, record.localPath, error);
      return "unsafe";
    }
    if (safePath === null) return "missing";
    const current = await stat(longPath(safePath)).then(
      (st) => ({ st, ok: true as const }),
      (err: NodeJS.ErrnoException) => ({ st: null, ok: err?.code === "ENOENT" }),
    );
    if (!current.ok) return "unreadable";
    if (!current.st) return "missing";
    // A row that only says what the server has describes no file here.
    return !isAdoptedRecord(record) && localMatchesRecord(current.st, record) ? "unchanged" : "changed";
  }

  /**
   * Move a file into <sync root>/.dosya-trash/<its relative path>, never
   * replacing anything already there (a numbered name is picked instead).
   * Same volume as the file, so this is a rename: no bytes are copied.
   */
  private async quarantineLocalFile(rt: PairRuntime, absPath: string, relPath: string): Promise<void> {
    // Every folder on the way, .dosya-trash itself included, is created or
    // checked by prepareSafeSyncPath, which refuses a symbolic link or
    // junction at any step (bounty report 2026-12-18, ct_K2QK). A plain
    // mkdir -p and join followed a .dosya-trash planted as a link (the
    // scanner ignores that folder), and the quarantine move then carried a
    // synced file out of the sync folder, for example into a login-items
    // or Startup folder. Each candidate name is checked again just before
    // its move.
    const first = await prepareSyncTrashPath(rt.pair.localPath, relPath, { createParents: true });
    const { base, ext } = splitExtension(basename(relPath));
    const parentRel = relPath.slice(0, relPath.length - basename(relPath).length);
    for (let n = 0; n < 1000; n++) {
      const candidateRel = n === 0 ? relPath : parentRel + withRoomFor(` (${n})`, base, ext, (name) => diskTakesName(dirname(first), name));
      const candidate = await prepareSyncTrashPath(rt.pair.localPath, candidateRel, { createParents: false });
      try {
        await moveNoReplace(longPath(absPath), longPath(candidate));
        return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
    }
    throw new Error(`No free name for "${relPath}" in ${SYNC_TRASH_DIR}`);
  }

  // ── Path safety ───────────────────────────────────────────────────

  private recordUnsafePath(rt: PairRuntime, relPath: string, error: UnsafeSyncPathError): void {
    if (error instanceof SensitiveSyncPathError) {
      this.recordSensitiveRefusal(rt, relPath, error);
      return;
    }
    const known = this.index.getError(rt.pair.id, relPath)?.error === error.message;
    this.putError(rt, {
      filePath: relPath,
      error: error.message,
      retryCount: 0,
      lastAttemptAt: Date.now(),
      permanent: false,
      kind: "unsafe-path",
    });
    if (!(error instanceof NameTooLongError)) this.log(rt.pair.id, `Skipped unsafe sync path: ${relPath}`);
    else if (!known) this.log(rt.pair.id, error.message);
  }

  /**
   * What could not be written here is settled by the server, too: the file got
   * another name there, or was deleted. Nothing is tried at the old path again,
   * so its row goes now instead of a week later. A path that still has a record
   * is not done with, whatever the listing says.
   */
  private forgetUnlisted(rt: PairRuntime, snapshot: RemoteSnapshot | RemoteListing): void {
    if (this.index.countErrors(rt.pair.id) === 0) return;
    const listing = toListing(snapshot, rt.pair.remoteFolderId);
    let folders: Set<string> | null = null;
    for (const { filePath, kind } of [...this.index.iterErrors(rt.pair.id)]) {
      if (kind !== "unsafe-path" && kind !== "download") continue;
      if (this.index.getFileByPath(rt.pair.id, filePath) || this.index.getFolder(rt.pair.id, filePath)) continue;
      const key = pathKey(filePath);
      if (listing.filesAtKey(key).length > 0) continue;
      folders ??= new Set([...listing.folderPaths().values()].map(pathKey));
      if (!folders.has(key)) this.dropError(rt, filePath);
    }
  }

  private recordLocalDeletionFailure(rt: PairRuntime, relPath: string, error: unknown): void {
    if (error instanceof UnsafeSyncPathError) {
      this.recordUnsafePath(rt, relPath, error);
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    const existing = this.index.getError(rt.pair.id, relPath);
    this.putError(rt, {
      filePath: relPath,
      error: `Could not remove local file: ${message}`,
      retryCount: (existing?.retryCount ?? 0) + 1,
      lastAttemptAt: Date.now(),
      permanent: false,
      kind: "local",
    });
    console.error(`[sync] Could not remove local ${relPath}:`, message);
  }

  /**
   * True when this pair never writes `relPath` from the server: Git metadata
   * (always) or a path under one of the pair's excludes. Every remote pass
   * asks, so an excluded `.git/hooks/pre-commit` is not created whichever
   * mode or poller delivered it (bounty 2026-11-07, recheck 2026-11-11).
   */
  private remotePathIgnored(rt: PairRuntime, relPath: string, isDirectory: boolean): boolean {
    return isRemotePathIgnored(relPath, isDirectory, rt.pair.excludedPatterns, rt.pair.localPath, REMOTE_FOLDS_CASE);
  }

  /** The executor-side form of remotePathIgnored: refuse, never write. */
  private assertRemoteWritable(rt: PairRuntime, relPath: string, isDirectory: boolean): void {
    if (this.remotePathIgnored(rt, relPath, isDirectory)) {
      throw new UnsafeSyncPathError(relPath, "excluded from this sync pair, so nothing is written there");
    }
    const sensitive = this.sensitiveWriteRefusal(rt, relPath, isDirectory);
    if (sensitive) throw sensitive;
  }

  /**
   * The refusal for a server-to-local write of a path that can run code or
   * grant access here (`.vscode/tasks.json`, `.claude/settings.json`,
   * `.npmrc`, a PowerShell profile: sensitive-path.ts), or null when the
   * write may go ahead. A collaborator on a two-way or pull pair, or a File
   * Request uploader, could place such a file in someone's sync root and it
   * was written silently (bounty report 2026-12-13). Only the server-to-local
   * direction is refused: a sensitive file that already lives here keeps
   * uploading. The pair opts in with allowSensitive, which only the main
   * process sets, after a native confirmation (sync:set-allow-sensitive).
   *
   * Called from every write the server dictates: a download's target
   * (prepareDownloadTarget, also under the remote fast path and a move's
   * fallback fetch), a local folder creation (both via assertRemoteWritable),
   * a local move to a server name, and a conflict resolution that would pull
   * the server copy (raiseConflict, resolveConflict).
   *
   * `movedFrom` is for the move: the file is here already, under that name,
   * and the two names allow it to follow the folder around it
   * (sensitiveMoveReason). Whether that folder moved is for movedAlong to say.
   */
  private sensitiveWriteRefusal(rt: PairRuntime, relPath: string, isDirectory: boolean, movedFrom?: string): SensitiveSyncPathError | null {
    if (rt.pair.allowSensitive === true) return null;
    // The pair's root counts too: a root of ~/.ssh makes a plain
    // `authorized_keys` the live login list, and a root of <repo>/.github
    // makes a plain `workflows/ci.yml` a live workflow.
    const reason = movedFrom === undefined
      ? sensitiveWriteReason(rt.pair.localPath, relPath, { directory: isDirectory })
      : sensitiveMoveReason(rt.pair.localPath, movedFrom, relPath);
    return reason ? new SensitiveSyncPathError(relPath, reason) : null;
  }

  /**
   * Ledger a refused sensitive write once. The planner proposes the same
   * write every cycle (the server still has the file), so an unchanged row
   * is left alone: no log line, no status churn, nothing fetched. The row is
   * an "unsafe-path" one, not permanent: permanent would also stop this
   * path's local edits uploading, and the deletion gate already reads
   * "unsafe-path" as "never written here".
   */
  private recordSensitiveRefusal(rt: PairRuntime, relPath: string, error: SensitiveSyncPathError): void {
    const existing = this.index.getError(rt.pair.id, relPath);
    if (existing?.kind === "unsafe-path" && existing.error === error.message) return;
    this.putError(rt, {
      filePath: relPath,
      error: error.message,
      retryCount: 0,
      lastAttemptAt: Date.now(),
      permanent: false,
      kind: "unsafe-path",
    });
    const listing = rt.poller?.remoteStore();
    for (const file of listing?.filesAtKey(indexPathKey(relPath)) ?? []) this.foldersOf(rt).keepPlace(listing, file);
    this.log(rt.pair.id, `Skipped "${relPath}" from the server: ${error.reason}`);
    this.addNotice(rt, "sensitive-skipped",
      "Some files from the server were not written because they can run code or change settings on this computer. "
      + "They are listed with the files not synced. Allow them only if you trust everyone who can add files to this folder.");
  }

  /** `relPath` is in step again: so are the folders above it, and with the last refusal its notice goes. */
  private clearSensitiveRefusal(rt: PairRuntime, relPath: string): void {
    for (let path = relPath; path !== "."; path = dirname(path)) {
      if (this.index.getError(rt.pair.id, path)?.kind === "unsafe-path") this.dropError(rt, path);
    }
    if (!rt.notices.has("sensitive-skipped")) return;
    for (const err of this.index.iterErrors(rt.pair.id)) if (err.kind === "unsafe-path") return;
    rt.notices.delete("sensitive-skipped");
  }

  private foldersOf(rt: PairRuntime): ProtectedFolders {
    return (rt.protectedFolders ??= new ProtectedFolders(this.index, rt.pair.id, rt.pair.remoteFolderId));
  }

  /**
   * Whether a protected file was edited here since the last sync, for one
   * whose version on the server is refused. The two can stay different for
   * months, and apps save such files again and again without changing them.
   * Going by the time alone, those old bytes read as the later edit and
   * replaced what was changed on another computer. So the bytes decide.
   *
   * `held` is an edit that was not sent before and has not changed since, or
   * a file nobody can say it of.
   */
  private async localEdit(rt: PairRuntime, record: SyncFileRecord, abs: string): Promise<"none" | "held" | "edited"> {
    const local = await stat(longPath(abs)).catch(() => null);
    if (!local?.isFile()) return "held";
    const sameStamp = local.size === record.localSizeBytes && local.mtimeMs === record.localMtimeMs;
    if (sameStamp && record.contentHash) return "none";
    const md5 = await hashFile(longPath(abs)).catch(() => undefined);
    if (!md5) return sameStamp ? "none" : "held";
    if (sameStamp || md5 === record.contentHash) {
      this.putFile(rt, { ...record, contentHash: md5, localSizeBytes: local.size, localMtimeMs: local.mtimeMs, localCtimeMs: local.ctimeMs, onDisk: true });
      return "none";
    }
    const folders = this.foldersOf(rt);
    const before = folders.heldEdit(record.remoteId);
    const isUnknown = !record.contentHash && !before && local.size === record.localSizeBytes;
    if (isUnknown) folders.holdEdit(record.remoteId, md5);
    return isUnknown || before === md5 ? "held" : "edited";
  }

  /** Remember an edit that is not sent now, so that saving it again does not make it a newer one. */
  private async holdEdit(rt: PairRuntime, record: SyncFileRecord, abs: string): Promise<void> {
    const md5 = await hashFile(longPath(abs)).catch(() => undefined);
    if (md5) this.foldersOf(rt).holdEdit(record.remoteId, md5);
  }

  /**
   * Whether a planned upload of a protected file is kept back, because it
   * would replace a version that was never written here: the file was not
   * edited since the last sync, or was never in sync here at all (a plugin
   * installed by hand, with its default settings). The second is a question
   * for the user, in every kind of pair.
   */
  private async keepsUploadBack(rt: PairRuntime, action: Extract<SyncAction, { type: "upload-update" }>): Promise<boolean> {
    const { pair } = rt;
    if (pair.syncMode !== "two-way" || pair.allowSensitive === true) return false;
    const relPath = toRelPath(pair.localPath, action.localPath);
    const refusal = this.sensitiveWriteRefusal(rt, relPath, false);
    if (!refusal) return false;
    const record = this.index.getFileById(pair.id, action.existingRecord.remoteId) ?? action.existingRecord;
    const listed = rt.poller?.remoteStore()?.getListed(record.remoteId);
    if (!isAdoptedRecord(record)) {
      if (!listed || (listed.version === record.remoteVersion && listed.sizeBytes === record.remoteSizeBytes)) return false;
      const edit = await this.localEdit(rt, record, action.localPath);
      if (edit !== "held") this.conflicts.removePath(pair.id, action.localPath);
      if (edit === "edited") return false;
      if (edit === "none") {
        this.recordSensitiveRefusal(rt, relPath, refusal);
        return true;
      }
    }
    const local = await stat(longPath(action.localPath)).catch(() => null);
    if (!local) return true;
    const asked = this.conflicts.atPath(pair.id, action.localPath);
    if (asked?.localMtimeMs === local.mtimeMs && asked.localSizeBytes === local.size) return true;
    const conflict: SyncConflict = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
      pairId: pair.id, localPath: action.localPath, remoteName: listed?.name ?? record.remoteName, remoteId: record.remoteId,
      localMtimeMs: local.mtimeMs, remoteUpdatedAt: listed?.updatedAt ?? record.remoteUpdatedAt,
      localSizeBytes: local.size, remoteSizeBytes: listed?.sizeBytes ?? record.remoteSizeBytes, detectedAt: Date.now(),
    };
    if (await this.adoptIdenticalConflict(rt, conflict)) return true;
    this.conflicts.removePath(pair.id, action.localPath);
    this.recordSensitiveRefusal(rt, relPath, refusal);
    await this.raiseConflict(rt, conflict);
    return true;
  }

  /**
   * The local side of a conflict whose server version is refused here. An
   * edit that is certainly the later one goes up as the next version, and the
   * refused version stays in the file's history. A file that was only saved
   * again is no edit: nothing is sent and nothing is asked. Otherwise nothing
   * is sent and the card stays, as it does for a file that was never in sync
   * here (a plugin installed by hand, with its default settings).
   */
  private async sendLaterEdit(rt: PairRuntime, conflict: SyncConflict, relPath: string): Promise<void> {
    const { pair } = rt;
    const record = this.index.getFileById(pair.id, conflict.remoteId);
    if (pair.syncMode !== "two-way" || !record || isAdoptedRecord(record)) return;
    const edit = await this.localEdit(rt, record, conflict.localPath);
    if (edit === "none") { this.conflicts.remove(conflict.id); return; }
    const local = await stat(longPath(conflict.localPath)).catch(() => null);
    // The server counts in seconds, so one and the same second says nothing.
    const isLater = (updatedAt: number): boolean => !!local && updatedAt > 0 && Math.floor(local.mtimeMs / 1000) > updatedAt;
    this.conflicts.askAgainOnceSaved(conflict.id);
    if (edit === "held") return;
    if (!isLater(conflict.remoteUpdatedAt)) return this.holdEdit(rt, record, conflict.localPath);

    this.conflicts.remove(conflict.id);
    // Met by an upload of this very file: the next pass has the newer version
    // in its listing and judges it.
    if ([...this.activeTransfers].some((t) => t.pairId === pair.id && t.filePath === relPath)) return;
    // A connection that is lost here is no question for the user either: the
    // caller lists the file as not synced and the next pass is here again.
    const served = await this.client.getFileIntegrity(conflict.remoteId);
    if (!served || !isLater(served.updatedAt)) {
      this.conflicts.add(conflict);
      this.conflicts.askAgainOnceSaved(conflict.id);
      if (served) await this.holdEdit(rt, record, conflict.localPath);
      return;
    }
    // Sent as an edit of the refused version, so one that arrives meanwhile
    // is still not replaced (the version guard of the upload).
    this.putFile(rt, { ...record, remoteVersion: served.version, remoteUpdatedAt: served.updatedAt, remoteSizeBytes: served.sizeBytes });
    try {
      await this.uploadLocalFile(rt, conflict.localPath, relPath);
    } finally {
      // Not sent after all: the file here is still an edit of the version before.
      if (this.index.getFileById(pair.id, conflict.remoteId)?.remoteVersion === served.version) this.putFile(rt, record);
    }
    if (this.index.getError(pair.id, relPath)) return;
    this.foldersOf(rt).holdEdit(record.remoteId, undefined);
    this.clearSensitiveRefusal(rt, relPath);
    this.log(pair.id, `Sent your later edit of "${relPath}" - the version from the server is in the file's version history`);
  }

  /** The listed files that were refused here and that this computer does not have. */
  private refusedFiles(rt: PairRuntime): ListedFile[] {
    const paths = [...this.index.iterErrors(rt.pair.id)].filter((err) => err.kind === "unsafe-path").map((err) => err.filePath);
    const listing = paths.length > 0 ? rt.poller?.remoteStore() : null;
    if (!listing) return [];
    return paths
      .flatMap((path) => listing.filesAtKey(indexPathKey(path)))
      .filter((f) => !this.index.getFileById(rt.pair.id, f.id));
  }

  /** Refused files whose folder is new here, for one pass (see renamedElsewhere). */
  private arrivals(rt: PairRuntime): Arrivals | null {
    const listing = rt.poller?.remoteStore();
    const refused = listing ? this.refusedFiles(rt) : [];
    return listing && refused.length > 0 ? new Arrivals(listing, this.foldersOf(rt), refused) : null;
  }

  /**
   * Protected files that came back in a new folder, where they were refused,
   * and whose old ones still have to be deleted here (see renamedElsewhere).
   * The deletion valve counts the new ones as part of the folder, as it does
   * for every other file. Otherwise a vault that is renamed on another
   * computer reads as more than half deleted and stays in both places.
   */
  private countRenamedElsewhere(rt: PairRuntime): number {
    const { pair } = rt;
    this.foldersOf(rt).look(rt.poller?.remoteStore());
    const arrivals = this.arrivals(rt);
    if (!arrivals || arrivals.size === 0) return 0;
    const isGone = (record: SyncFileRecord): boolean => !rt.poller?.remoteStore()?.hasFile(record.remoteId);
    const old = new Set<string>();
    /** Where a new folder was before, by a file in it that kept its size. */
    const before = new Map<string, string>();
    for (const size of arrivals.sizes) {
      for (const record of this.index.findFilesBySize(pair.id, size)) {
        const found = arrivals.for(record.localPath);
        if (!found || !isGone(record)) continue;
        const file = found.list.find((f) => f.sizeBytes === size);
        if (!file || !this.movedAlong(rt, record.localPath, file)) continue;
        before.set(arrivals.placeOf(file), found.old);
        arrivals.take(file);
        old.add(record.remoteId);
      }
    }
    // One of another size counts with the rest of its folder.
    for (const file of arrivals.files()) {
      const place = arrivals.placeOf(file);
      const was = before.get(place);
      if (was === undefined) continue;
      const record = this.index.getFileByPath(pair.id, was + file.relPath!.slice(was === "" ? place.length + 1 : place.length));
      if (record && isGone(record)) old.add(record.remoteId);
    }
    return old.size;
  }

  /** Whether a protected file that is `file` on the server now is the one from `from` after the folder around it moved. */
  private movedAlong(rt: PairRuntime, from: string, file: Pick<ListedFile, "folderId" | "relPath">): boolean {
    return file.relPath !== null && this.sensitiveWriteRefusal(rt, file.relPath, false) !== null
      && this.sensitiveWriteRefusal(rt, file.relPath, false, from) === null
      && this.foldersOf(rt).sameFolder(rt.poller?.remoteStore(), from, file);
  }

  /**
   * The move of a file that waits here for an answer (raiseConflict) when its
   * folder was renamed on the server. A file that was never in sync here is
   * planned as a conflict every time, or as a download in a pair where the
   * last change wins, and never as a move.
   */
  private moveOfHeldFile(rt: PairRuntime, held: Pick<SyncConflict, "remoteId" | "localPath">): MoveLocal | null {
    const { pair } = rt;
    const from = toRelPath(pair.localPath, held.localPath);
    if (!this.sensitiveWriteRefusal(rt, from, false)) return null;
    const file = rt.poller?.remoteStore()?.getListed(held.remoteId);
    const record = this.index.getFileById(pair.id, held.remoteId);
    if (!record || !file?.relPath || file.relPath === from || !this.movedAlong(rt, from, file)) return null;
    return { type: "move-local", record, remoteFile: file.info, oldLocalPath: held.localPath, newLocalPath: join(pair.localPath, file.relPath) };
  }

  /**
   * A folder renamed on another computer arrives as new files and the
   * deletion of the old ones. For a protected file that is a deletion here
   * and a refusal of the new one, and nothing would be left. So the file here
   * belongs to the new one from now on and moves along, as it does when the
   * server renames the folder. With the same bytes it is in sync there. With
   * other bytes, and nothing left of the old folder on the server, it moves as
   * it is and only the new content is refused. Null for every other deletion.
   * `arrived` gives the arrivals of this pass.
   */
  private async renamedElsewhere(
    rt: PairRuntime, action: Extract<SyncAction, { type: "delete-local" }>, arrived: () => Arrivals | null,
  ): Promise<MoveLocal | null> {
    const { pair } = rt;
    const { record } = action;
    if (!this.sensitiveWriteRefusal(rt, record.localPath, false)) return null;
    const arrivals = arrived();
    const found = arrivals?.for(record.localPath);
    if (!arrivals || !found) return null;
    const goals = arrivals.goalsOf(found, (dir) => this.index.listFilesUnder(pair.id, dir))
      .filter((f) => !existsSync(longPath(join(pair.localPath, f.relPath!))) && this.movedAlong(rt, record.localPath, f));
    if (goals.length === 0 || !existsSync(longPath(action.localPath))) return null;

    const moveTo = (file: ListedFile, bytes: Partial<SyncFileRecord>, info: Partial<RemoteFileInfo> = {}): MoveLocal => {
      const renamed: SyncFileRecord = {
        ...record, remoteId: file.id, remoteName: file.name, remoteFolderId: file.folderId, syncedAt: Date.now(), ...bytes,
      };
      this.index.transaction(() => {
        this.dropFile(rt, record.remoteId);
        this.putFile(rt, renamed);
      });
      arrivals.take(file);
      return {
        type: "move-local", record: renamed, oldLocalPath: action.localPath, newLocalPath: join(pair.localPath, file.relPath!),
        remoteFile: { ...file.info, ...info },
      };
    };
    // A file that cannot be read, or a server that does not answer: nobody
    // knows whether it is the same one, so nothing is removed. A deletion that
    // fails is listed and tried again in the next pass.
    const digests = await hashFileDigests(action.localPath);
    for (const file of goals) {
      if (file.sizeBytes !== record.localSizeBytes) continue;
      const served = await this.client.getFileIntegrity(file.id);
      if (!served) throw new Error(`could not check whether it was moved to "${file.relPath}"`);
      if (served.contentHash === null && Date.now() / 1000 - file.updatedAt < WAIT_FOR_CHECKSUM_S) {
        throw new Error(`the server is still checking the file it was moved to, "${file.relPath}"`);
      }
      if (served.contentHash !== digests.sha256) continue;
      return moveTo(
        file,
        { remoteSizeBytes: served.sizeBytes, remoteUpdatedAt: served.updatedAt, remoteVersion: served.version, contentHash: digests.md5 },
        { size_bytes: served.sizeBytes, updated_at: served.updatedAt, current_version: served.version },
      );
    }
    // In a folder that is still there, this one file was deleted.
    if (!arrivals.isGone(found.old, arrivals.placeOf(goals[0]))) return null;
    // Version 0: the record is about the bytes both sides had before.
    return moveTo(goals[0], { remoteVersion: 0, remoteUpdatedAt: 0 });
  }

  /**
   * A file whose new name on the server this computer did not follow, because
   * it was refused or its new place was taken. Then what is here under the old
   * name is only the left-over, and deleting that deletes nothing there.
   * Answers the name on the server, or null.
   */
  private leftOverOf(rt: PairRuntime, record: SyncFileRecord): string | null {
    const servedAt = this.index.remoteFilePath(rt.pair.id, record.remoteId)?.relPath;
    if (!servedAt || indexPathKey(servedAt) === indexPathKey(record.localPath)) return null;
    return this.sensitiveWriteRefusal(rt, servedAt, false) !== null
      || neverMaterialisedLocally(record, this.index.getError(rt.pair.id, servedAt)) ? servedAt : null;
  }

  private forgetLeftOver(rt: PairRuntime, record: SyncFileRecord, servedAt: string): void {
    this.dropFile(rt, record.remoteId);
    this.dropError(rt, record.localPath);
    this.log(rt.pair.id, `Kept "${servedAt}" on the server - only what was left of it here, "${record.localPath}", was deleted`);
  }

  /**
   * Put right by hand: the server has the file under a new name, this
   * computer did not follow, and the user moved or copied it there. When the
   * file at the new place has the same bytes, it is the synced one from now on
   * and an unedited copy at the old place goes to the trash. Without this the
   * move fails in every pass, and no edit is ever sent again.
   */
  private async placedByHand(rt: PairRuntime, action: MoveLocal, oldRelPath: string, newRelPath: string): Promise<boolean> {
    const { record, remoteFile } = action;
    const [old, placed] = await Promise.all([action.oldLocalPath, action.newLocalPath].map((abs) => lstat(longPath(abs)).catch(() => null)));
    if (!placed?.isFile() || placed.size !== record.localSizeBytes) return false;
    if (old && (!old.isFile() || !localMatchesRecord(old, record) || (old.ino === placed.ino && old.dev === placed.dev))) return false;
    const newPath = await prepareSafeSyncPath(rt.pair.localPath, newRelPath, { kind: "file", createParents: false }).catch(() => null);
    if (!newPath) return false;
    if (old || !record.contentHash || await hashFile(longPath(newPath)).catch(() => undefined) !== record.contentHash) {
      const digests = await hashFileDigests(newPath).catch(() => null);
      const known = old ? (await hashFileDigests(action.oldLocalPath).catch(() => null))?.sha256
        : remoteFile.current_version === record.remoteVersion ? (await this.client.getFileIntegrity(record.remoteId).catch(() => null))?.contentHash
        : undefined;
      if (!digests || !known || digests.sha256 !== known) return false;
    }
    if (old) await this.removeLocalFile(rt, action.oldLocalPath);
    this.landMovedFile(rt, action, oldRelPath, newRelPath, { localMtimeMs: placed.mtimeMs, onDisk: true });
    this.log(rt.pair.id, `"${newRelPath}" was put in its new place here by hand - it is in sync again`);
    return true;
  }

  /**
   * Record a file that is at its new place. The server's own answer (the
   * snapshot) is what the record must carry now: the rename bumped its
   * updated_at, and a record left with the old one reads as "changed on the
   * server" next cycle - a pointless re-download, or a false conflict /
   * last-write-wins overwrite if the file was edited here meanwhile. Only a
   * PURE rename adopts it: when the version or size moved too, the old values
   * stay so the next cycle still downloads the new bytes.
   */
  private landMovedFile(
    rt: PairRuntime, action: MoveLocal, oldRelPath: string, newRelPath: string, local: Partial<SyncFileRecord> | null,
  ): void {
    const pureRename = action.remoteFile.current_version === action.record.remoteVersion
      && action.remoteFile.size_bytes === action.record.remoteSizeBytes;
    this.putFile(rt, {
      ...action.record,
      localPath: newRelPath,
      remoteName: action.remoteFile.name,
      remoteFolderId: action.remoteFile.folder_id,
      ...(pureRename ? { remoteUpdatedAt: action.remoteFile.updated_at, remoteVersion: action.remoteFile.current_version } : {}),
      ...(local ?? { localMtimeMs: action.record.localMtimeMs }),
    });
    this.dropError(rt, oldRelPath);
    this.conflicts.removePath(rt.pair.id, action.oldLocalPath);
    this.markRecentDownload(action.newLocalPath);
    this.dropError(rt, newRelPath);
    // A renamed folder keeps its id. Without a row at its new path
    // every later edit in it waits for a folder "not on the server yet".
    const listing = rt.poller?.remoteStore();
    for (let dir = listing?.folders.get(action.remoteFile.folder_id ?? ""); listing && dir; dir = listing.folders.get(dir.parent_id ?? "")) {
      const path = listing.folderPaths().get(dir.id);
      if (!path || this.index.getFolder(rt.pair.id, path)) break;
      this.putFolder(rt, { remoteId: dir.id, remoteName: dir.name, remoteParentId: dir.parent_id, localPath: path, syncedAt: Date.now() });
    }
    // Newer bytes that came with the rename, or an edit saved here
    // meanwhile: the next pass has to look at the file again.
    if (!pureRename || !local) this.notePendingPaths(rt, [{ type: "change", path: action.newLocalPath }]);
    const content = this.sensitiveWriteRefusal(rt, newRelPath, false);
    if (content) {
      this.clearSensitiveRefusal(rt, newRelPath);
      if (!pureRename) this.recordSensitiveRefusal(rt, newRelPath, content);
    }
  }

  private async prepareDownloadTarget(rt: PairRuntime, relPath: string): Promise<{
    absPath: string;
    assertPathSafe: () => Promise<void>;
  }> {
    this.assertRemoteWritable(rt, relPath, false);
    const absPath = await prepareSafeSyncPath(rt.pair.localPath, relPath, {
      kind: "file", createParents: true,
    });
    // The folder the file goes into, pinned by device and inode (bounty
    // report 2026-12-20). prepareSafeSyncPath refuses a symbolic link at any
    // step; this also refuses a folder that was moved away and replaced by
    // another one during the download.
    const parent = dirname(absPath);
    const pinned = await lstat(parent, { bigint: true });
    return {
      absPath,
      assertPathSafe: async () => {
        const checked = await prepareSafeSyncPath(rt.pair.localPath, relPath, {
          kind: "file", createParents: false,
        });
        if (checked !== absPath) {
          throw new UnsafeSyncPathError(relPath, "sync root changed during download");
        }
        const now = await lstat(parent, { bigint: true }).catch(() => null);
        if (!now || now.isSymbolicLink() || now.dev !== pinned.dev || now.ino !== pinned.ino) {
          throw new UnsafeSyncPathError(relPath, "destination folder was replaced during download");
        }
      },
    };
  }

  // ── Path index helpers (O(1) lookups) ─────────────────────────────

  /**
   * Path lookup now goes to the index: `files_by_path` replaces the old
   * in-memory PathIndex, and `getFileByPath` applies the same NFC +
   * case-folded key. Holding a second copy of every path in RAM was a
   * meaningful share of the memory that killed a 500K-file sync.
   */
  /**
   * What a path the native watcher saw vanish used to be, from the index: a
   * tracked file, or a folder (with every tracked file and folder under it,
   * which chokidar used to report one unlink at a time). The native watcher
   * keeps no names in memory, so this is its only memory of the tree.
   */
  private describeMissingPath(pairId: string, root: string, absPath: string): MissingDescription {
    const relPath = toRelPath(root, absPath);
    if (!relPath || relPath.startsWith("..")) return { kind: "unknown" };
    const folder = this.index.getFolder(pairId, relPath);
    const files = this.index.listFilesUnder(pairId, relPath);
    if (folder || files.length > 0) {
      return {
        kind: "dir",
        files: files.map((f) => join(root, f.localPath)),
        dirs: this.index.listFoldersUnder(pairId, relPath).map((d) => join(root, d)),
      };
    }
    if (this.index.getFileByPath(pairId, relPath)) return { kind: "file" };
    return { kind: "unknown" };
  }

  private lookupByPath(rt: PairRuntime, relPath: string): { remoteId: string; record: SyncFileRecord } | undefined {
    const record = this.index.getFileByPath(rt.pair.id, relPath);
    return record ? { remoteId: record.remoteId, record } : undefined;
  }

  // ── Recent download tracking (prevents re-upload loop) ────────────

  private markRecentDownload(absPath: string): void {
    this.recentDownloads.set(absKey(absPath), Date.now());
  }

  private isRecentDownload(absPath: string): boolean {
    const key = absKey(absPath);
    const ts = this.recentDownloads.get(key);
    if (!ts) return false;
    if (Date.now() - ts > RECENT_DOWNLOAD_TTL_MS) {
      this.recentDownloads.delete(key);
      return false;
    }
    return true;
  }

  // ── Start / stop pairs ────────────────────────────────────────────

  /**
   * The all-defaults PairRuntime shared by startPair's early-exit branches
   * (no sandbox grant, folder not found): no watcher, no poller, nothing in
   * flight. Deliberately neutral on status/errorMessage - every call site
   * states its own, so a park reason can never be mistaken for the one
   * generic one happened to be baked into the factory. Call sites spread the
   * result and override releaseFolderAccess once a grant was actually taken.
   */
  private baseRuntime(pair: SyncPair, state: SyncPairState, status: SyncPairStatus, errorMessage: string | null): PairRuntime {
    return {
      pair,
      state,
      watcher: null,
      poller: null,
      releaseFolderAccess: null,
      status,
      errorMessage,
      syncing: false,
      queuedSync: false,
      queuedEvents: new Map(),
      queuedOverflow: false,
      rateLimitResumeTimer: null,
      rescanTimer: null,
      notices: new Map(),
      pendingDeletion: null,
      totalFilesInBatch: 0,
      completedFilesInBatch: 0,
      totalBytesInBatch: 0,
      completedBytesInBatch: 0,
      batchStartedAt: 0,
      phase: null,
      scannedFiles: 0,
      scannedFolders: 0,
      statusText: "",
      localDirty: true,
      lastFullLocalScanAt: 0,
      syncStartedAt: 0,
      lastProgressAt: 0,
      lastProgressLogAt: 0,
    };
  }

  private async startPair(pair: SyncPair): Promise<void> {
    // Sync must only run while logged in. The engine is only started with a
    // session present, and every path that spins up watchers/pollers/scans
    // funnels through here - so a stopped engine (logged out) never grows
    // sync machinery, no matter which IPC call or timer fires.
    if (!this.started) {
      console.log("[sync] startPair skipped - engine not started:", pair.id);
      return;
    }
    if (this.runtimes.has(pair.id)) return;
    pair = this.pairForRuntime(pair);
    console.log("[sync] startPair:", pair.id, "mode:", pair.syncMode, "path:", pair.localPath);

    // Hoisted so the catch below can release a grant taken earlier in the
    // try, and so the mode-wiring tail after the try can still see what the
    // try built. `grant` defaults to an always-ok no-op release so a release
    // call before it is ever reassigned (should the sandbox call itself
    // throw) is a no-op rather than a crash.
    let grant: AccessHandle = { ok: true, release: () => {} };
    let state!: SyncPairState;
    let mode!: SyncMode;
    let needsLocalWatch = false;
    let watcher: LocalWatcher | null = null;
    let poller: RemotePoller | null = null;
    let rt!: PairRuntime;

    try {
      // Take the sandbox grant BEFORE touching the folder. Outside a Mac App
      // Store build this always succeeds with a no-op release. Inside one,
      // the filesystem calls just below would otherwise fail and be
      // misreported as "sync folder not found" when the real cause is a
      // missing grant.
      grant = this.env.folderAccess
        ? this.env.folderAccess(pair.bookmark, pair.localPath)
        : { ok: true as const, release: () => {} };
      if (!grant.ok) {
        console.log("[sync] startPair denied - no macOS grant for", pair.localPath, `(${grant.reason})`);
        const deniedRt: PairRuntime = this.baseRuntime(
          pair,
          await loadPairState(pair.id),
          "needs-permission",
          "macOS needs permission to this folder again. Reselect it to restore sync.",
        );
        this.runtimes.set(pair.id, deniedRt);
        this.armIdleTimers();
        this.emitStatus();
        return;
      }

      // Orphaned .dosya-sync-tmp files from crashed downloads. Two-way and
      // push pairs delete them during their first scan walk (reconciler.ts
      // scanLocal, scanAndUpload), so only the download-only modes, which
      // never walk the tree, pay for a separate pass.
      if (pair.syncMode === "pull" || pair.syncMode === "pull-safe") {
        try {
          await this.cleanupTempFiles(pair);
        } catch {}
      }

      try {
        await access(pair.localPath);
      } catch {
        const notFoundRt: PairRuntime = {
          ...this.baseRuntime(pair, await loadPairState(pair.id), "error", `Sync folder not found: ${pair.localPath}`),
          releaseFolderAccess: grant.release,
        };
        this.runtimes.set(pair.id, notFoundRt);
        this.armIdleTimers();
        this.retryLater(notFoundRt); // an external drive is often plugged in later
        this.emitStatus();
        return;
      }

      // Fetch the workspace's actual default region
      try {
        const wsRegion = await this.client.getWorkspaceRegion(pair.workspaceId);
        if (wsRegion && wsRegion !== pair.region) {
          pair.region = wsRegion;
          if (this.config) {
            const idx = this.config.pairs.findIndex(p => p.id === pair.id);
            if (idx !== -1) {
              this.config.pairs[idx].region = wsRegion;
              await saveConfig(this.config);
            }
          }
        }
      } catch (err: any) {
        console.error("[sync] Failed to fetch workspace region:", err.message);
      }

      state = await loadPairState(pair.id);

      // Create a root folder on the server matching the local folder name
      if (!pair.remoteFolderId && !state.rootFolderCreated) {
        try {
          const folderName = basename(pair.localPath);
          const folderId = await this.client.createFolder(
            pair.workspaceId,
            folderName,
            null,
          );
          pair.remoteFolderId = folderId;
          // No runtime exists yet at this point in startPair, so this writes
          // through to the index directly rather than via putPairMeta.
          state.rootFolderCreated = true;
          this.index.setPairMeta(pair.id, { rootFolderCreated: true });
          console.log(`[sync] Created root folder on server: "${folderName}" → ${folderId}`);

          try {
            await this.client.setFolderSyncFlag(folderId, true);
          } catch (e: any) {
            console.error("[sync] Failed to set sync flag:", e.message);
          }

          if (this.config) {
            const idx = this.config.pairs.findIndex(p => p.id === pair.id);
            if (idx !== -1) {
              this.config.pairs[idx].remoteFolderId = folderId;
              await saveConfig(this.config);
            }
          }
        } catch (err: any) {
          console.error("[sync] Failed to create root folder:", err.message);
        }
      }

      this.forgetExcluded(pair);

      mode = pair.syncMode || "push-safe";
      needsLocalWatch = ["two-way", "push", "push-safe"].includes(mode);
      const needsRemotePoll = ["two-way", "pull", "pull-safe"].includes(mode);

      if (needsLocalWatch) {
        // Adaptive debounce: large trees get longer debounce to reduce CPU churn
        const trackedFiles = this.index.countFiles(pair.id);
        const debounceMs = trackedFiles > 5000 ? 2000 : 1000;
        const maxWaitMs = trackedFiles > 5000 ? 8000 : 5000;
        watcher = new LocalWatcher(pair.localPath, debounceMs, maxWaitMs, pair.excludedPatterns, {
          describeMissing: (absPath) => this.describeMissingPath(pair.id, pair.localPath, absPath),
          maxWatchedDirs: MAX_WATCHED_DIRS[this.budget.tier],
          maxWatchedFiles: MAX_WATCHED_FILES[this.budget.tier],
          nativeMaxRawPaths: NATIVE_MAX_RAW_PATHS[this.budget.tier],
          nativeResolveParallel: NATIVE_RESOLVE_PARALLEL[this.budget.tier],
          nativeMaxWalkEvents: NATIVE_MAX_WALK_EVENTS[this.budget.tier],
          maxPendingEvents: MAX_PENDING_EVENTS[this.budget.tier],
          trackedFiles,
        });
      }
      if (needsRemotePoll) {
        // Every polling mode keeps the remote listing on disk
        // (remote-store.ts): two-way plans from its change set, the pull
        // modes read it through indexed queries (pull-plan.ts).
        poller = new RemotePoller(
          this.client,
          pair,
          new SqliteRemoteStore(this.index, pair.id, pair.remoteFolderId),
        );
      }

      // A hold never outlives the process that made it (see pendingDeletion).
      this.index.clearHeldDeletions(pair.id);
      rt = {
        pair, state, watcher, poller,
        releaseFolderAccess: grant.release,
        status: "idle",
        errorMessage: null,
        syncing: false,
        queuedSync: false,
        queuedEvents: new Map(),
        queuedOverflow: false,
        rateLimitResumeTimer: null,
        rescanTimer: null,
        notices: new Map(),
        pendingDeletion: null,
        totalFilesInBatch: 0,
        completedFilesInBatch: 0,
        totalBytesInBatch: 0,
        completedBytesInBatch: 0,
        batchStartedAt: 0,
        phase: null,
        scannedFiles: 0,
        scannedFolders: 0,
        statusText: "",
        localDirty: true,
        lastFullLocalScanAt: 0,
        syncStartedAt: 0,
        lastProgressAt: 0,
        lastProgressLogAt: 0,
      };

      this.runtimes.set(pair.id, rt);
      this.armIdleTimers();
    } catch (err) {
      // Nothing between taking the grant and storing the runtime may leak
      // it: loadPairState, countFiles and `new LocalWatcher` can all throw,
      // and with no runtime stored yet, nothing else would ever call
      // release() for this attempt. The two branches above that already
      // stored a runtime returned before reaching here, so this only
      // fires for a genuine failure. `grant` may still be the pre-try
      // no-op default (a throw before the sandbox call ran) or a denied
      // grant with nothing to release - only the ok branch has one.
      if (grant.ok) grant.release();
      throw err;
    }

    if (mode === "two-way") {
      // ── Two-way mode ──
      // 1. Run initial reconcile immediately (downloads + uploads)
      // 2. Then start watcher + poller for ongoing changes
      if (poller) {
        poller.on("snapshot", (snapshot: RemoteSnapshot | RemoteListing) => {
          this.clearOffline(rt); // a snapshot arrived, so the server is reachable
          this.runReconcile(pair.id, snapshot);
        });
        poller.on("error", (err: Error) => {
          if (err.message === "SESSION_EXPIRED") {
            this.sessionExpired(rt);
            this.emitStatus();
          } else if (err instanceof MaintenanceError) {
            this.setMaintenance(rt, err.message);
          } else if (isRateLimitError(err)) {
            this.pauseForRateLimit(rt, getRetryAfterMs(err)).catch((e) => this.logSwallowed("pauseForRateLimit", e));
          } else if (isOfflineError(err)) {
            // The poller backs off quietly on its own; without this the pair
            // stayed "idle" and the tray kept saying everything was synced.
            this.setOffline(rt);
          } else {
            this.pollFailed(rt, err);
          }
        });
      }
      if (watcher) {
        watcher.on("batch", (events: WatchEvent[]) => {
          this.notePendingPaths(rt, events);
          if (poller) poller.triggerNow();
        });
        watcher.on("error", (err: Error) => {
          console.error(`[sync] watcher error for ${pair.id}:`, err.message);
        });
        // In two-way mode the poller already does a full local scan on its own
        // schedule, so losing the watcher degrades latency, not correctness.
        watcher.on("degraded", (reason?: string) => {
          this.log(pair.id, `${degradedWatchCause(reason)} - relying on periodic reconcile scans`);
          this.addNotice(rt, "degraded-watch",
            `${degradedWatchNotice(reason)} Changes are picked up by periodic scans instead, so they may take a few minutes to sync.`);
          rt.localDirty = true;
        });
        // Events were lost (or a burst too large to plan path by path): the
        // next reconcile walks the whole tree.
        watcher.on("overflow", () => {
          rt.localDirty = true;
          if (poller) poller.triggerNow();
        });
      }

      // Run initial reconcile, then start watcher + poller for ongoing changes
      this.runInitialReconcile(pair.id)
        .catch((e) => this.logSwallowed("runInitialReconcile", e))
        .then(() => this.ensureLive(rt));
    } else {
      // ── Push / push-safe modes: direct upload on watcher events ──
      if (watcher) {
        watcher.on("batch", (events: WatchEvent[]) => {
          this.handleLocalChanges(pair.id, events);
        });
        watcher.on("error", (err: Error) => {
          console.error(`[sync] watcher error for ${pair.id}:`, err.message);
        });
        // Tree too large to watch live (EMFILE) - the watcher is the only
        // change trigger in push modes, so fall back to periodic full rescans
        // so nothing is missed.
        watcher.on("degraded", (reason?: string) => {
          this.log(pair.id, `${degradedWatchCause(reason)} - switching to periodic rescans`);
          this.addNotice(rt, "degraded-watch",
            `${degradedWatchNotice(reason)} It is rescanned every ${Math.round(DEGRADED_RESCAN_MS / 60000)} minutes to an hour instead, so changes may take that long to sync.`);
          this.startPeriodicRescan(pair.id);
        });
        // The watcher lost events (a kernel queue overflow, a broken native
        // stream, a folder moved in too large to report entry by entry). The
        // watcher is the only change trigger here, so rescan the whole tree.
        // A batch that merely hit the pending cap was delivered whole and
        // needs nothing more.
        watcher.on("overflow", (kind?: string) => {
          if (kind === "lost") this.runInitialScan(pair.id);
        });
        // One handle for the whole tree costs no walk of its own, so it is
        // open before the scan and nothing saved behind the scan is missed.
        // chokidar reads the whole tree to start: deferred to after the scan
        // (see runInitialScan).
        if (watcher.backendKind() === "native") this.ensureLive(rt);
      }
      // ── Pull / pull-safe modes: poller handles downloads ─��
      if (poller && !needsLocalWatch) {
        poller.on("snapshot", (snapshot: RemoteSnapshot | SqliteRemoteStore) => {
          this.clearOffline(rt);
          this.handleRemoteChanges(pair.id, snapshot);
        });
        poller.on("error", (err: Error) => {
          if (err.message === "SESSION_EXPIRED") {
            this.sessionExpired(rt);
            this.emitStatus();
          } else if (err instanceof MaintenanceError) {
            this.setMaintenance(rt, err.message);
          } else if (isRateLimitError(err)) {
            this.pauseForRateLimit(rt, getRetryAfterMs(err)).catch((e) => this.logSwallowed("pauseForRateLimit", e));
          } else if (isOfflineError(err)) {
            this.setOffline(rt);
          } else {
            this.pollFailed(rt, err);
          }
        });
        poller.start();
      }
      // Initial scan for push modes
      if (needsLocalWatch) {
        this.runInitialScan(pair.id);
      }
    }

    this.emitStatus();
  }

  /**
   * Forget what is on record about files the pair leaves out by now. A row left
   * behind would still speak for its file: deleting the folder above it here
   * would delete it on the server as well. Nothing is touched on either side.
   * Done once per list, and again when patterns get a meaning they did not have.
   */
  private forgetExcluded(pair: SyncPair): void {
    const key = `excludes_applied:${pair.id}`;
    const list = JSON.stringify([EXCLUDE_RULES_VERSION, pair.localPath, pair.excludedPatterns]);
    if (this.index.getMeta(key) === list) return;
    const leftOut = pathIgnoreTest(pair.localPath, pair.excludedPatterns);
    const files: string[] = [];
    for (const f of this.index.iterFiles(pair.id)) if (leftOut(f.localPath, false)) files.push(f.remoteId);
    const folders: string[] = [];
    for (const f of this.index.iterFolders(pair.id)) if (leftOut(f.localPath, true)) folders.push(f.localPath);
    const errors: string[] = [];
    for (const e of this.index.iterErrors(pair.id)) if (leftOut(e.filePath, undefined)) errors.push(e.filePath);
    this.index.transaction(() => {
      for (const id of files) this.index.deleteFileById(pair.id, id);
      for (const relPath of folders) this.index.deleteFolder(pair.id, relPath);
      for (const relPath of errors) this.index.clearError(pair.id, relPath);
      this.index.setMeta(key, list);
    });
    if (files.length > 0) {
      this.log(pair.id, `${files.length.toLocaleString()} synced file(s) are excluded now. They stay here and on the server, but changes are no longer synced.`);
    }
  }

  /**
   * Fall back to periodic full rescans for a pair whose folder is too large to
   * watch live (EMFILE). Cheap compared to polling every path: the scan uses
   * the same mtime/size fast-path the initial scan does.
   */
  private startPeriodicRescan(pairId: string): void {
    const rt = this.runtimes.get(pairId);
    if (!rt || rt.rescanTimer) return;
    rt.unwatchedWalks = 0;
    const arm = (): void => {
      // One timer at a time, re-armed after each tick with the backed-off
      // interval (unwatchedWalkIntervalMs). stopPair / stop clear it.
      rt.rescanTimer = setTimeout(() => {
        const cur = this.runtimes.get(pairId);
        if (!cur || cur !== rt || this.stopped || rt.rescanTimer === null) return;
        if (!isParked(cur) && !cur.syncing) {
          rt.unwatchedWalks = (rt.unwatchedWalks ?? 0) + 1;
          this.runInitialScan(pairId);
        }
        arm();
      }, unwatchedWalkIntervalMs(rt.unwatchedWalks ?? 0, this.appVisible));
    };
    arm();
  }

  private async stopPair(pairId: string): Promise<void> {
    const rt = this.runtimes.get(pairId);
    if (!rt) return;
    if (rt.rescanTimer) {
      clearInterval(rt.rescanTimer);
      rt.rescanTimer = null;
    }
    // Signal workers to stop before tearing down
    rt.status = "paused";
    rt.syncing = false;
    rt.watcher?.removeAllListeners();
    await rt.watcher?.stop();
    rt.poller?.removeAllListeners();
    rt.poller?.stop();
    if (rt.rateLimitResumeTimer) {
      clearTimeout(rt.rateLimitResumeTimer);
      rt.rateLimitResumeTimer = null;
    }
    this.clearRetry(rt);
    // Let workers see the paused status and bail out
    await new Promise<void>(r => setTimeout(r, 100));
    rt.releaseFolderAccess?.();
    rt.releaseFolderAccess = null;
    this.runtimes.delete(pairId);
    this.armIdleTimers();
    this.opCounts.drop(pairId);
  }

  /** Start a pair anew whose folder was missing when it was started. */
  private async reopenPair(rt: PairRuntime): Promise<void> {
    const pairId = rt.pair.id;
    await this.withConfigLock(async () => {
      const pair = this.config?.pairs.find((p) => p.id === pairId);
      if (!this.isCurrent(rt) || !pair?.enabled) return; // removed or changed since
      await this.stopPair(pairId);
      await this.startPair(pair);
    });
    this.emitStatus();
  }

  // ── Reconcile (two-way mode) ──────────────────────────────────────

  private async runReconcile(pairId: string, snapshot: RemoteSnapshot | RemoteListing): Promise<void> {
    const rt = this.runtimes.get(pairId);
    if (!rt || isParked(rt)) return;
    if (rt.syncing) { rt.queuedSync = true; return; }

    rt.syncing = true;
    rt.status = "syncing";
    this.beginSyncCycle(rt);
    this.emitStatus();

    // Two-way pairs with a remote store plan incrementally between full
    // walks; a plain snapshot (anything else) keeps the older full / remote-
    // only split.
    const store = snapshot instanceof SqliteRemoteStore ? snapshot : null;
    let afterSuccess: (() => void) | null = null;
    let afterFailure: (() => void) | null = null;
    let executionStarted = false;

    try {
      // No plan at all while the root is gone or unreadable (an unplugged
      // drive, a trashed folder): every tracked file would read as deleted
      // here, and downloads would recreate the root on the wrong volume.
      const rootProblem = await syncRootProblem(rt.pair.localPath);
      if (rootProblem) throw new SyncRootUnavailableError(rootProblem);

      // Skip expensive local filesystem scan if:
      // 1. Watcher hasn't reported any local changes (localDirty = false)
      // 2. A full scan was done within the last 5 minutes
      // This saves 15+ seconds of I/O on every 30s poll cycle for 150K files.
      const FULL_SCAN_INTERVAL = 5 * 60 * 1000; // 5 minutes
      const planMode = store
        ? this.twoWayPlanMode(rt, store)
        : rt.localDirty || Date.now() - rt.lastFullLocalScanAt > FULL_SCAN_INTERVAL ? "full" : "remote-only";

      let actions: SyncAction[];
      this.clearUnknownParentErrors(rt);
      this.clearCaseCollisionErrors(rt);
      // Re-raised below if this cycle withholds deletions too. An incremental
      // cycle leaves a full walk's held deletions on screen until that walk
      // runs again.
      if (planMode !== "incremental" || !rt.retryFullAt) rt.notices.delete("deletions-held");
      let suppressed = false;
      // Deletions over the threshold are asked about, the way the watcher
      // path asks (holdPendingDeletion), instead of being held behind a notice
      // and retried every five minutes with the same answer (audit S3).
      // Cloud-side ones first (files gone from this disk while the app was
      // closed, or while the watcher missed them). When the cycle holds none
      // of those, a mass deletion that arrived FROM the server (the other
      // device confirmed its own question) is asked about in the other
      // direction (audit S3b): nothing is removed here on a server's say-so,
      // the user decides. An incomplete scan is never a question.
      let askAbout: { remoteId: string; localPath: string }[] = [];
      let askDirection: DeletionDirection = "local";
      const onSuppressed = (count: number, reason: SuppressionReason, removed?: SyncAction[]) => {
        // Files kept under a locked folder are not deletions waiting for a
        // healthier pass: no early re-walk, nothing held back from consuming.
        if (reason !== "withheld") suppressed = true;
        if (reason === "over-threshold" && removed && !rt.pendingDeletion) {
          const fromDisk = removed
            .filter((a): a is Extract<SyncAction, { type: "delete-remote" }> => a.type === "delete-remote")
            .map((a) => ({ remoteId: a.remoteId, localPath: a.record.localPath }));
          if (fromDisk.length > 0) {
            askAbout = fromDisk;
            askDirection = "local";
          } else {
            askAbout = removed
              .filter((a): a is Extract<SyncAction, { type: "delete-local" }> => a.type === "delete-local")
              .map((a) => ({ remoteId: a.record.remoteId, localPath: a.record.localPath }));
            askDirection = "remote";
          }
        }
        this.reportSuppressedDeletions(rt, count - askAbout.length, reason);
      };
      if (planMode === "full") {
        rt.statusText = "Scanning for changes...";
        this.emitStatus();
        // Changes that arrive while this walk runs stay pending for the next plan.
        const seq = store?.maxChangeSeq() ?? 0;
        const wasAllDirty = store?.allDirty() ?? false;
        const pendingAtStart = rt.pendingPaths;
        rt.pendingPaths = new Map();
        const wasDirty = rt.localDirty;
        rt.localDirty = false; // set again meanwhile, it asks for another walk
        afterFailure = () => {
          if (wasDirty) rt.localDirty = true;
          this.restorePendingPaths(rt, pendingAtStart);
        };
        let scanIncomplete = false;
        actions = await reconcileWindowed(rt.pair, snapshot, this.baseViewFor(rt), this.windowIo(rt), this.fullPlanWindow(), (files, folders) => {
          rt.scannedFiles = files;
          rt.scannedFolders = folders;
          this.markProgress(rt, `Scanned ${files.toLocaleString()} local files, ${folders.toLocaleString()} folders...`);
          this.emitStatus();
        }, (skipped) => this.reportSkippedTooLarge(rt, skipped), (files) => this.recordUnknownParents(rt, files),
           onSuppressed,
           (ids) => ids.forEach(id => this.dropFile(rt, id)),
           (groups) => this.recordCaseCollisions(rt, groups),
           (scan) => { scanIncomplete = scan.incomplete; });
        rt.lastFullLocalScanAt = Date.now();
        if (store) {
          rt.lastFullScanIncomplete = scanIncomplete;
          // Withheld deletions get another walk soon, as the 5-minute cadence
          // used to give them, instead of waiting for the safety interval.
          rt.retryFullAt = suppressed ? Date.now() + TWO_WAY_RETRY_FULL_MS : 0;
          afterSuccess = () => store.consumeChanges(seq, wasAllDirty);
        }
      } else if (planMode === "incremental" && store) {
        const pending = rt.pendingPaths ?? new Map<string, boolean>();
        rt.pendingPaths = new Map();
        const changes = store.changes(TWO_WAY_MAX_REMOTE_CHANGES[this.budget.tier] + 1);
        const maxSeq = changes.reduce((m, c) => Math.max(m, c.seq), 0);
        const paths: string[] = [];
        const trees: string[] = [];
        for (const [relPath, isTree] of pending) (isTree ? trees : paths).push(relPath);
        // Files that failed last time are re-planned until they succeed: a
        // failure is recorded in the ledger, not in the watcher.
        for (const err of this.index.iterErrors(pairId)) {
          if (!isUnknownParentError(err) && !isCaseCollisionError(err)) paths.push(err.filePath);
        }
        const pairIdx = pairId;
        actions = await reconcileIncremental(rt.pair, store, this.baseViewFor(rt), {
          renameCandidates: this.renameCandidatesFor(rt, new Map()),
          paths,
          trees,
          remoteFileIds: changes.filter((c) => c.kind === "file").map((c) => c.remoteId),
          remoteFolders: changes.filter((c) => c.kind === "folder").map((c) => ({ remoteId: c.remoteId, oldPath: c.oldPath })),
          baseAtKey: (key) => this.index.listFilesAtPath(pairIdx, key),
          baseUnder: (dir) => this.index.listFilesUnder(pairIdx, dir),
          baseFoldersUnder: (dir) => this.index.listFoldersUnder(pairIdx, dir),
          baseAtKeys: (keys) => this.index.listFilesAtPathKeys(pairIdx, keys),
          baseByIds: (ids) => this.index.getFilesByIds(pairIdx, ids),
          assumeIncomplete: rt.lastFullScanIncomplete === true,
        }, (skipped) => this.reportSkippedTooLarge(rt, skipped), (files) => this.recordUnknownParents(rt, files),
           onSuppressed,
           (ids) => ids.forEach(id => this.dropFile(rt, id)),
           (groups) => this.recordCaseCollisions(rt, groups));
        afterFailure = () => this.restorePendingPaths(rt, pending);
        afterSuccess = () => {
          if (suppressed) {
            // Held deletions are re-planned next cycle (and re-reported),
            // as a full walk would keep doing, so nothing is consumed.
            this.restorePendingPaths(rt, pending);
          } else {
            store.consumeChanges(maxSeq);
          }
        };
      } else {
        // Remote-only diff: only check for new/changed/deleted remote files
        // against stored state. No local filesystem walk.
        actions = await reconcileRemoteOnly(rt.pair, snapshot, this.baseViewFor(rt),
          (files) => this.recordUnknownParents(rt, files),
          onSuppressed,
          (groups) => this.recordCaseCollisions(rt, groups));
      }

      if (askAbout.length > 0 && !this.stopped && (rt.status as SyncPairStatus) !== "paused") {
        // As on the watcher path: the pair pauses with the question, and the
        // rest of this plan is derived again by the full rescan that follows
        // the answer (resumeAfterDecision). What this walk consumed is put back.
        afterFailure?.();
        await this.holdPendingDeletion(rt, { files: askAbout, folders: [] }, undefined, askDirection);
        return;
      }

      executionStarted = true;
      await this.executeActions(rt, actions);

      if (this.stopped || (rt.status as SyncPairStatus) === "paused") {
        afterFailure?.();
        return;
      }

      await this.flushSyncFlags();

      afterSuccess?.();
      // Two-way never reaches the push scan's prune, so a row for a file no
      // pass retries (an upload that failed before the file was deleted)
      // would otherwise stay forever. One indexed DELETE per pass.
      this.pruneStaleErrors(rt);
      await this.forgetGoneFolders(rt);
      await this.dropErrorsOfGonePaths(rt);
      this.forgetUnlisted(rt, snapshot);
      this.finishRun(rt);
      this.putPairMeta(rt, { lastFullSyncAt: Date.now(), lastRemotePollAt: Date.now() });
    } catch (err: any) {
      afterFailure?.();
      // A cycle that failed part way may have applied some of its plan; the
      // next two-way plan re-derives everything from a full walk. A failure
      // before anything executed that is the network, the session, a rate
      // limit or maintenance lost nothing local: the pending paths and the
      // change set were put back above, so the next incremental plan covers
      // the same ground without walking the whole tree again.
      if (store && (executionStarted || !endsTheRun(err))) rt.localDirty = true;
      if (this.stopped || (rt.status as SyncPairStatus) === "paused") return;
      this.failRun(rt, err);
    } finally {
      this.endRun(rt);
      this.requestQueuedReconcile(rt);
    }
  }

  /**
   * Which kind of plan a store-backed two-way cycle makes. A full walk at
   * start, after "Sync now", resume, an overflow or a failed cycle (all of
   * which set localDirty), when the store has no usable change set, every
   * few minutes while live watching is off, soon after withheld deletions,
   * and on the slow safety interval (once per session while hidden).
   * Otherwise only what changed is planned.
   */
  private twoWayPlanMode(rt: PairRuntime, store: SqliteRemoteStore): "full" | "incremental" {
    if (rt.localDirty) return "full";
    if (store.allDirty() || store.changeCount() > TWO_WAY_MAX_REMOTE_CHANGES[this.budget.tier]) return "full";
    const now = Date.now();
    const watching = rt.watcher?.isWatching() === true && !rt.watcher.isDegraded();
    if (watching) rt.unwatchedWalks = 0;
    else if (now - rt.lastFullLocalScanAt > unwatchedWalkIntervalMs(rt.unwatchedWalks ?? 0, this.appVisible)) {
      rt.unwatchedWalks = (rt.unwatchedWalks ?? 0) + 1;
      return "full";
    }
    if (rt.retryFullAt && now >= rt.retryFullAt) return "full";
    if (now - rt.lastFullLocalScanAt > TWO_WAY_SAFETY_FULL_MS) {
      if (this.appVisible) return "full";
      if (!rt.hiddenSafetyScanDone) {
        rt.hiddenSafetyScanDone = true;
        return "full";
      }
    }
    return "incremental";
  }

  /** Two-way watcher batch: remember what changed for the next incremental plan. */
  private notePendingPaths(rt: PairRuntime, events: WatchEvent[]): void {
    if (!rt.pendingPaths) rt.pendingPaths = new Map();
    for (const ev of events) {
      const rel = toRelPath(rt.pair.localPath, ev.path);
      if (!rel || rel.startsWith("..")) continue;
      const tree = ev.type === "addDir" || ev.type === "unlinkDir";
      if (tree || !rt.pendingPaths.has(rel)) rt.pendingPaths.set(rel, tree || rt.pendingPaths.get(rel) === true);
    }
    if (rt.pendingPaths.size > TWO_WAY_MAX_PENDING_PATHS[this.budget.tier]) {
      // More than an incremental plan is worth: one walk instead.
      rt.pendingPaths.clear();
      rt.localDirty = true;
    }
  }

  /** Put paths a cycle took back, when that cycle did not finish. */
  private restorePendingPaths(rt: PairRuntime, taken: Map<string, boolean> | undefined): void {
    if (!taken || taken.size === 0) return;
    if (!rt.pendingPaths) rt.pendingPaths = new Map();
    for (const [rel, tree] of taken) {
      if (tree || !rt.pendingPaths.has(rel)) rt.pendingPaths.set(rel, tree || rt.pendingPaths.get(rel) === true);
    }
    if (rt.pendingPaths.size > TWO_WAY_MAX_PENDING_PATHS[this.budget.tier]) {
      rt.pendingPaths.clear();
      rt.localDirty = true;
    }
  }

  private requestQueuedReconcile(rt: PairRuntime): void {
    if (!rt.queuedSync || rt.pair.syncMode !== "two-way" || this.stopped || rt.status !== "idle") return;
    rt.queuedSync = false;
    // A store-backed pair knows what the queued request was about: watcher
    // paths wait in pendingPaths and "Sync now" / retry set localDirty
    // themselves. Without a store the next plan has to walk.
    if (!rt.poller?.isStoreBacked()) rt.localDirty = true;
    rt.poller?.triggerNow();
  }

  private async executeActions(rt: PairRuntime, actions: SyncAction[]): Promise<void> {
    if (rt.pair.allowSensitive !== true) this.foldersOf(rt).look(rt.poller?.remoteStore());

    // Count file transfer actions and compute total bytes for progress UI
    const fileActions = actions.filter(a =>
      a.type === "download-new" || a.type === "download-update" ||
      a.type === "upload-new" || a.type === "upload-update"
    );
    let totalBytes = 0;
    for (const a of fileActions) {
      if (a.type === "download-new" || a.type === "download-update") {
        totalBytes += a.remoteFile.size_bytes;
      } else if (a.type === "upload-new") {
        totalBytes += a.stat.sizeBytes;
      } else if (a.type === "upload-update") {
        totalBytes += a.stat.sizeBytes;
      }
    }
    rt.phase = "transferring";
    rt.totalFilesInBatch = fileActions.length;
    rt.completedFilesInBatch = 0;
    rt.totalBytesInBatch = totalBytes;
    rt.completedBytesInBatch = 0;
    rt.batchStartedAt = Date.now();
    if (fileActions.length > 0) {
      rt.statusText = `Syncing ${fileActions.length.toLocaleString()} files...`;
    }
    this.emitStatus();

    // ── Partition actions by type for optimal execution order ──
    // 1. Create local folders (must exist before downloads)
    // 2. Concurrent downloads (8 workers)
    // 3. Create remote folders (must exist before uploads)
    // 4. Concurrent uploads (via uploadLocalFile which uses semaphore)
    // 5. Sequential: moves, deletes, conflicts
    const localFolderActions = actions.filter(a => a.type === "create-local-folder");
    const heldMoves: MoveLocal[] = [];
    const refusedUpdates: Extract<SyncAction, { type: "download-update" }>[] = [];
    const downloadActions = actions.filter((a): a is Extract<SyncAction, { type: "download-new" | "download-update" }> => {
      if (a.type !== "download-new" && a.type !== "download-update") return false;
      // Refused before the download manifest is asked for, so a skipped
      // sensitive file costs no request on any cycle (see sensitiveWriteRefusal).
      const target = a.type === "download-new" ? join(a.localDir, a.remoteFile.name) : a.localPath;
      const relPath = toRelPath(rt.pair.localPath, target);
      const sensitive = this.sensitiveWriteRefusal(rt, relPath, false);
      if (sensitive) {
        const here = a.type === "download-update" ? join(rt.pair.localPath, a.existingRecord.localPath) : target;
        const along = here !== target && existsSync(longPath(here)) && !existsSync(longPath(target))
          ? this.moveOfHeldFile(rt, { remoteId: a.remoteFile.id, localPath: here })
          : null;
        if (along) { heldMoves.push(along); return false; }
        this.recordSensitiveRefusal(rt, relPath, sensitive);
        if (a.type === "download-new") this.conflicts.removePath(rt.pair.id, target);
        else refusedUpdates.push(a);
        return false;
      }
      return true;
    });
    // The version both sides had is about to be only here. Note its bytes, or
    // that the file was edited since, while that can still be told.
    if (rt.pair.syncMode === "two-way") {
      for (const { existingRecord, localPath } of refusedUpdates) {
        const record = this.index.getFileById(rt.pair.id, existingRecord.remoteId);
        const abs = record ? join(rt.pair.localPath, record.localPath) : localPath;
        if (record && !isAdoptedRecord(record) && await this.localEdit(rt, record, abs) === "edited") await this.holdEdit(rt, record, abs);
      }
    }
    const remoteFolderActions = actions.filter(a => a.type === "create-remote-folder");
    const uploadActions: Extract<SyncAction, { type: "upload-new" | "upload-update" }>[] = [];
    for (const a of actions) {
      if (a.type === "upload-new" || (a.type === "upload-update" && !(await this.keepsUploadBack(rt, a)))) uploadActions.push(a);
    }
    const otherActions = [...heldMoves, ...actions.filter(a =>
      a.type === "move-local" || a.type === "move-remote" || a.type === "delete-local" || a.type === "delete-remote" || a.type === "conflict"
    )];

    // Step 1: Create local folders (parallel, local I/O only)
    if (localFolderActions.length > 0) {
      rt.statusText = `Creating ${localFolderActions.length} local folders...`;
      this.emitStatus();
      await Promise.all(localFolderActions.map(async (action) => {
        if (action.type !== "create-local-folder") return;
        const folderPath = join(action.localDir, action.name);
        const relPath = toRelPath(rt.pair.localPath, folderPath);
        try {
          this.assertRemoteWritable(rt, relPath, true);
          await prepareSafeSyncPath(rt.pair.localPath, relPath, {
            kind: "directory", createParents: true,
          });
          this.dropError(rt, relPath);
        } catch (error) {
          if (!(error instanceof UnsafeSyncPathError)) throw error;
          this.recordUnsafePath(rt, relPath, error);
        }
      }));
    }

    // Step 2: Concurrent downloads via presigned URLs (100 concurrent, direct to R2)
    if (downloadActions.length > 0) {
      // Guard disk space before writing any bytes.
      const dlBytes = downloadActions.reduce(
        (n, a) => n + ((a.type === "download-new" || a.type === "download-update") ? a.remoteFile.size_bytes : 0),
        0,
      );
      await this.ensureDiskSpace(rt.pair.localPath, dlBytes);

      rt.statusText = `Downloading ${downloadActions.length.toLocaleString()} files...`;
      this.emitStatus();

      // Collect file IDs for presigned URL batch request
      const dlFileIds = downloadActions
        .map(a => a.remoteFile.id)
        .filter(Boolean);

      // Get presigned URLs in one batch (500 per request)
      let presignedMap = new Map<string, { url: string; name: string; size: number }>();
      try {
        presignedMap = await this.client.requestDownloadManifest(rt.pair.workspaceId, dlFileIds);
      } catch (err: any) {
        if (err.message === "SESSION_EXPIRED") throw err;
        // Presigned endpoint not available - fall back to Worker-proxied downloads
        this.log(rt.pair.id, "Presigned download not available, using fallback");
      }

      // The Worker-proxied fallback acquires the transfer semaphore per file,
      // so its pool never needs to be wider than the transfer limit (the
      // runPool call below); the direct door uses the presigned sizing.
      const landed = this.openLandedBatch(rt);
      let dlFatalErr: Error | null = null;

      // One download. Sized live by runPool, so a budget that drops under
      // memory pressure narrows the pool between files.
      const dlOne = async (action: SyncAction): Promise<void> => {
        let absPath: string;
        let relPath: string;
        if (action.type === "download-new") {
          absPath = join(action.localDir, action.remoteFile.name);
          relPath = toRelPath(rt.pair.localPath, absPath);
        } else if (action.type === "download-update") {
          absPath = action.localPath;
          relPath = toRelPath(rt.pair.localPath, absPath);
        } else return;

        const failed = this.index.getError(rt.pair.id, relPath);
        // Older versions gave up on long names, which can be fetched now.
        const dlErr = failed?.error.startsWith("ENAMETOOLONG") ? undefined : failed;
        if (dlErr?.permanent) return;
        if (dlErr && dlErr.retryCount >= MAX_FILE_RETRIES) { this.putError(rt, { ...dlErr, permanent: true }); return; }

        // download-update may replace the local file only if nothing changed
        // since the plan looked at it (the scan-time view, or the base
        // record when the plan never scanned). A planned last-write-wins
        // overwrite proceeds; an edit saved after the scan is refused. A
        // path that is now empty is safe to fill.
        // download-new expects NO file at the target; one that appeared since
        // the scan is the user's and must not be renamed over.
        const beforeReplace = action.type === "download-update"
          ? async () => {
              const now = await stat(longPath(absPath)).catch(() => null);
              if (!updateMayReplace(now, baselineFor(action))) {
                throw new LocalChangedDuringDownloadError(relPath);
              }
            }
          : async () => {
              const now = await stat(longPath(absPath)).catch(() => null);
              if (now) throw new LocalChangedDuringDownloadError(relPath);
            };
        // The client lands a download-new with link(), which refuses a file
        // that appeared between the guard above and the landing; a rename
        // would have replaced it (fuzz seed 1).
        const landing: DownloadLanding = action.type === "download-new" ? "create" : "replace";

        try {
          const destination = await this.prepareDownloadTarget(rt, relPath);
          absPath = destination.absPath;
          const presigned = presignedMap.get(action.remoteFile.id);
          if (presigned) {
            // Direct download from R2 via presigned URL - no Worker proxy
            await this.client.downloadFromPresignedUrl(
              presigned.url, absPath, action.remoteFile.size_bytes, undefined,
              destination.assertPathSafe, beforeReplace, landing,
            );
            // Give the file its real date (Contract 2), then record THAT
            // mtime so the next scan does not read the touch as an edit.
            const s = await applyDownloadedMtime(longPath(absPath), action.remoteFile.source_modified_at);
            this.markRecentDownload(absPath);
            // Recorded by flushLanded() with its slice, once the directory
            // holding it has been fsynced.
            await this.noteLanded(rt, landed, dirname(absPath), {
              remoteId: action.remoteFile.id,
              remoteName: action.remoteFile.name,
              remoteFolderId: action.remoteFile.folder_id,
              remoteSizeBytes: action.remoteFile.size_bytes,
              remoteUpdatedAt: action.remoteFile.updated_at,
              remoteVersion: action.remoteFile.current_version,
              localPath: relPath,
              localSizeBytes: s.size,
              localMtimeMs: s.mtimeMs,
              localCtimeMs: s.ctimeMs,
              onDisk: true,
              syncedAt: Date.now(),
            });
          } else {
            // Fallback: download through Worker
            await this.downloadRemoteFile(rt, action.remoteFile, absPath, relPath, beforeReplace, landed, landing);
          }
        } catch (dlE: any) {
          if (dlE.message === "SESSION_EXPIRED") { dlFatalErr = dlE; return; }
          if (isRateLimitError(dlE)) { dlFatalErr = dlE; return; }
          if (dlE instanceof UnsafeSyncPathError) {
            this.recordUnsafePath(rt, relPath, dlE);
            return;
          }
          if (dlE instanceof LocalChangedDuringDownloadError) {
            this.log(rt.pair.id, `"${relPath}" was ${action.type === "download-new" ? "created" : "edited"} here while the server copy was downloading - keeping your ${action.type === "download-new" ? "file" : "edit"} and treating it as a conflict`);
            const now = await stat(longPath(absPath)).catch(() => null);
            await this.raiseConflict(rt, {
              id: `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
              pairId: rt.pair.id,
              localPath: absPath,
              remoteName: action.remoteFile.name,
              remoteId: action.remoteFile.id,
              localMtimeMs: now?.mtimeMs ?? (action.type === "download-update" ? action.existingRecord.localMtimeMs : 0),
              remoteUpdatedAt: action.remoteFile.updated_at,
              localSizeBytes: now?.size ?? (action.type === "download-update" ? action.existingRecord.localSizeBytes : 0),
              remoteSizeBytes: action.remoteFile.size_bytes,
              detectedAt: Date.now(),
            });
            return;
          }
          this.recordFailedDownload(rt, relPath, dlE.message);
        }
        rt.completedFilesInBatch++;
        rt.completedBytesInBatch += action.remoteFile.size_bytes;
        this.markProgress(rt);
        this.emitStatus();
      };

      try {
        await runPool(
          downloadActions,
          () => (presignedMap.size > 0 ? this.directTransferConcurrency() : this.transferLimit()),
          dlOne,
          () => this.stopped || (rt.status as SyncPairStatus) === "paused" || dlFatalErr !== null,
        );
      } finally {
        // Whatever landed is made durable and recorded, even when a fatal
        // error (session, rate limit) cut the phase short.
        await this.closeLandedBatch(rt, landed);
      }
      if (dlFatalErr) throw dlFatalErr;
    }

    // Step 3: Create remote folders, parent before child: one depth level at
    // a time, each level in parallel (bounded). They used to be created one
    // by one, a round trip each.
    if (remoteFolderActions.length > 0) {
      rt.statusText = `Creating ${remoteFolderActions.length} remote folders...`;
      this.emitStatus();
      const wanted = new Set<string>();
      for (const action of remoteFolderActions) {
        if (action.type !== "create-remote-folder") continue;
        // Every ancestor the server does not have yet is created in its own
        // level too, so two siblings never race to create a shared parent.
        const parts = toRelPath(rt.pair.localPath, action.localPath).split("/");
        for (let i = 1; i <= parts.length; i++) {
          const p = parts.slice(0, i).join("/");
          if (!this.index.getFolder(rt.pair.id, p)) wanted.add(p);
        }
      }
      const levels = new Map<number, string[]>();
      for (const p of wanted) {
        const depth = p.split("/").length;
        const level = levels.get(depth);
        if (level) level.push(p);
        else levels.set(depth, [p]);
      }
      for (const depth of [...levels.keys()].sort((a, b) => a - b)) {
        if (this.stopped || (rt.status as SyncPairStatus) === "paused") return;
        await runPool(levels.get(depth)!, () => this.transferLimit(), async (relPath) => {
          try {
            await this.makeRemoteFolder(rt, relPath);
          } catch (folderErr: any) {
            if (endsTheRun(folderErr)) throw folderErr;
            // One folder that failed must not end the cycle before step 5's
            // deletes; its files defer on the missing parent.
            this.recordFolderFailure(rt, relPath, folderErr);
          }
        }, () => this.stopped || (rt.status as SyncPairStatus) === "paused");
      }
    }

    // Step 4: Concurrent uploads, bounded by the transfer limit (each upload
    // still takes a transfer permit). They used to run one at a time, so a
    // cycle with many small edits was one round trip per file. Small files go
    // first, smallest first, in their own pool; large ones (above the one-shot
    // size) share one slot among them while small files are still waiting, so
    // three 50 MB files no longer hold every 1 KB edit behind them (F15). Once
    // one side is done, the other has the whole limit.
    if (uploadActions.length > 0) {
      rt.statusText = `Uploading ${uploadActions.length.toLocaleString()} files...`;
      this.emitStatus();
      if (this.stopped || (rt.status as SyncPairStatus) === "paused") return;
      let small: typeof uploadActions = [];
      const large: typeof uploadActions = [];
      for (const a of uploadActions) ((a.type === "upload-new" || a.type === "upload-update") && a.stat.sizeBytes > LARGE_UPLOAD_BYTES ? large : small).push(a);
      small.sort((a, b) => sizeOfUpload(a) - sizeOfUpload(b));

      // F16: a burst of new small files takes the manifest route the push scan
      // uses - one manifest request, direct PUTs to R2, one commit - instead
      // of one Worker request streaming each file's bytes. Only files the
      // plan calls new and that have no row of their own qualify; the route
      // hands anything else back (an update door, a skipped name it could not
      // verify, a failed manifest) and those go through uploadLocalFile below
      // with the id and version guard it found.
      const viaManifest = new Map<string, Extract<SyncAction, { type: "upload-new" }>>();
      for (const a of small) {
        if (a.type === "upload-new" && a.stat.sizeBytes <= RemoteClient.BATCH_FILE_MAX) viaManifest.set(toRelPath(rt.pair.localPath, a.localPath), a);
      }
      const leftoverOpts = new Map<string, UploadOptions>();
      if (viaManifest.size >= TWO_WAY_MANIFEST_MIN_FILES) {
        const entries: UploadEntry[] = [];
        for (const [relPath, a] of viaManifest) entries.push({ absPath: a.localPath, relPath, isNew: true, sizeBytes: a.stat.sizeBytes });
        const leftovers: UploadEntry[] = [];
        await this.uploadSmallFiles(rt, entries, leftovers);
        if (this.stopped || (rt.status as SyncPairStatus) === "paused") return;
        for (const l of leftovers) leftoverOpts.set(l.relPath, { existingFileId: l.existingFileId, expectedVersion: l.expectedVersion });
        small = small.filter((a) => {
          const relPath = toRelPath(rt.pair.localPath, a.localPath);
          return !viaManifest.has(relPath) || leftoverOpts.has(relPath);
        });
      }

      let smallLeft = small.length;
      let largeLeft = large.length;
      let fatal: { err: unknown } | null = null;
      const stopUploads = (): boolean => fatal !== null || this.stopped || (rt.status as SyncPairStatus) === "paused";
      const upload = async (action: SyncAction): Promise<void> => {
        if (action.type !== "upload-new" && action.type !== "upload-update") return;
        const relPath = toRelPath(rt.pair.localPath, action.localPath);
        try {
          if (action.type === "upload-update" && action.checkContent && await this.adoptUnchangedDate(rt, action, relPath)) {
            rt.completedFilesInBatch++;
            rt.completedBytesInBatch += action.stat.sizeBytes;
            this.emitStatus();
            return;
          }
          const handedBack = leftoverOpts.get(relPath);
          if (handedBack) await this.uploadLocalFile(rt, action.localPath, relPath, handedBack);
          else await this.uploadLocalFile(rt, action.localPath, relPath);
        } catch (upErr: any) {
          // A single transient upload failure must NOT abort the batch - the
          // deletes queued in otherActions (below) would be dropped, and a
          // dropped remote deletion is permanent data loss. Session/rate-limit
          // errors are fatal for the whole cycle, so re-throw those; everything
          // else is recorded per-file (same shape scanAndUpload uses) and we
          // continue with the next action.
          if (upErr.message === "SESSION_EXPIRED" || isRateLimitError(upErr)) {
            fatal ??= { err: upErr };
            throw upErr;
          }
          console.error(`[sync] upload failed for ${relPath}:`, upErr.message);
          const existing = this.index.getError(rt.pair.id, relPath);
          this.putError(rt, {
            filePath: relPath,
            error: upErr.message,
            retryCount: (existing?.retryCount ?? 0) + 1,
            lastAttemptAt: Date.now(),
            permanent: isPermanentUploadError(upErr.message),
            kind: "upload",
          });
        } finally {
          if (action.stat.sizeBytes > LARGE_UPLOAD_BYTES) largeLeft--;
          else smallLeft--;
        }
        rt.completedFilesInBatch++;
        rt.completedBytesInBatch += action.stat.sizeBytes;
        this.emitStatus();
      };
      if (this.transferLimit() <= 1 || small.length === 0 || large.length === 0) {
        await runPool([...small, ...large], () => this.transferLimit(), upload, stopUploads);
      } else {
        const settled = await Promise.allSettled([
          runPool(small, () => (largeLeft > 0 ? Math.max(1, this.transferLimit() - 1) : this.transferLimit()), upload, stopUploads),
          runPool(large, () => (smallLeft > 0 ? 1 : this.transferLimit()), upload, stopUploads),
        ]);
        const failed = settled.find((s): s is PromiseRejectedResult => s.status === "rejected");
        if (failed) throw failed.reason;
      }
      if (this.stopped || (rt.status as SyncPairStatus) === "paused") return;
    }

    // Step 5: Sequential actions (moves, deletes, conflicts)
    let arrivedHere: { files: Arrivals | null } | undefined;
    for (const action of otherActions) {
      if (this.stopped || (rt.status as SyncPairStatus) === "paused") return;
      try {
        switch (action.type) {
          case "move-local": {
            const newRelPath = toRelPath(rt.pair.localPath, action.newLocalPath);
            const oldRelPath = toRelPath(rt.pair.localPath, action.oldLocalPath);
            if (!this.remotePathIgnored(rt, newRelPath, false) && await this.placedByHand(rt, action, oldRelPath, newRelPath)) break;
            let oldPath: string;
            try {
              oldPath = await prepareSafeSyncPath(rt.pair.localPath, oldRelPath, {
                kind: "file", createParents: false,
              });
            } catch (error) {
              if (!(error instanceof UnsafeSyncPathError)) throw error;
              this.recordUnsafePath(rt, oldRelPath, error);
              break;
            }
            let newPath: string;
            try {
              if (this.remotePathIgnored(rt, newRelPath, false)) this.assertRemoteWritable(rt, newRelPath, false);
              // A protected file that only moves along with the folder around
              // it is here already. Left behind, it would tear that folder apart.
              const refusal = this.sensitiveWriteRefusal(rt, newRelPath, false);
              if (refusal && !this.movedAlong(rt, oldRelPath, { folderId: action.remoteFile.folder_id, relPath: newRelPath })) throw refusal;
              if (refusal) this.foldersOf(rt).keepMove(rt.poller?.remoteStore(), oldRelPath, { folderId: action.remoteFile.folder_id, relPath: newRelPath });
              newPath = await prepareSafeSyncPath(rt.pair.localPath, newRelPath, {
                kind: "file", createParents: true,
              });
            } catch (error) {
              if (!(error instanceof UnsafeSyncPathError)) throw error;
              this.recordUnsafePath(rt, newRelPath, error);
              break;
            }
            try {
              const checkedOld = await prepareSafeSyncPath(rt.pair.localPath, oldRelPath, {
                kind: "file", createParents: false,
              });
              const checkedNew = await prepareSafeSyncPath(rt.pair.localPath, newRelPath, {
                kind: "file", createParents: false,
              });
              if (checkedOld !== oldPath || checkedNew !== newPath) {
                throw new UnsafeSyncPathError(newRelPath, "sync root changed during move");
              }
              // Never rename over a different file. The planner judged its own
              // scan, which leaves out ignored files, and the remote-only pass
              // never looks at the destination at all, so a remote rename onto
              // a local file's name replaced that file (bounty 2026-11-07). A
              // case-only rename of this same file is one inode and proceeds.
              if (await occupiedByOtherFile(longPath(oldPath), longPath(newPath))) {
                throw new UnsafeSyncPathError(newRelPath, "a different local file already exists here; rename one of them");
              }
              // A file created at the destination after that check would
              // still be replaced by fs.rename; this move fails instead.
              try {
                await moveNoReplace(longPath(oldPath), longPath(newPath));
              } catch (moveError) {
                if ((moveError as NodeJS.ErrnoException).code === "EEXIST") {
                  throw new UnsafeSyncPathError(newRelPath, "a different local file already exists here; rename one of them");
                }
                throw moveError;
              }
              const landedStat = await stat(longPath(newPath)).catch(() => null);
              // The move keeps the file's date, so another one is an edit, also
              // one that was saved in this very moment: it is still to be sent.
              // A row that was only adopted stays so: nobody has compared the
              // content yet, and the size alone proves nothing.
              const { record } = action;
              const unedited = !isAdoptedRecord(record)
                && landedStat?.size === record.localSizeBytes && landedStat.mtimeMs === record.localMtimeMs;
              this.landMovedFile(rt, action, oldRelPath, newRelPath, unedited ? { localMtimeMs: landedStat!.mtimeMs, onDisk: true } : null);
            } catch (error) {
              if (error instanceof UnsafeSyncPathError) {
                this.recordUnsafePath(rt, newRelPath, error);
                break;
              }
              // The fallback fetch is a fresh file at the new path, so it may
              // not land over anything that is already there. A protected file
              // is never fetched: it stays where it is and is tried again.
              try {
                await this.downloadRemoteFile(rt, action.remoteFile, newPath, newRelPath, async () => {
                  if (await stat(longPath(newPath)).catch(() => null)) throw new LocalChangedDuringDownloadError(newRelPath);
                });
              } catch (fetchError) {
                if (!(fetchError instanceof SensitiveSyncPathError)) throw fetchError;
                this.recordUnsafePath(rt, newRelPath, fetchError);
              }
            }
            break;
          }
          case "move-remote": {
            // The same file at a new local path: a case-only rename made on
            // this disk (planner case 5), or a file the rename pairing found
            // moved or renamed (audit F2/F20). The server copy is moved and
            // renamed to match; the bytes stay where they are.
            const oldRelPath = toRelPath(rt.pair.localPath, action.oldLocalPath);
            const newRelPath = toRelPath(rt.pair.localPath, action.newLocalPath);
            if (this.index.getError(rt.pair.id, newRelPath)?.permanent) break;
            const newName = newRelPath.split("/").pop()!;
            // Same rule as the upload path: a move whose destination folder
            // is not on the server yet waits for the cycle that has it,
            // never falls back to the root. Step 3 created this cycle's new
            // folders, so it is known by now in the ordinary case.
            const target = resolveParentFolderId(newRelPath, {
              rootFolderId: rt.pair.remoteFolderId,
              folderIdFor: (p) => this.remoteFolderIdAt(rt, p),
            });
            if (!target.known) {
              this.log(rt.pair.id, `"${oldRelPath}" moved to "${newRelPath}", whose folder is not on the server yet - moving it next time`);
              break;
            }
            const sameFolder = target.folderId === action.record.remoteFolderId;
            try {
              if (!sameFolder) await this.client.moveFile(action.record.remoteId, target.folderId);
              if (newName !== action.record.remoteName) await this.client.renameFile(action.record.remoteId, newName);
            } catch (moveErr: any) {
              if (moveErr?.message === "SESSION_EXPIRED" || isRateLimitError(moveErr)) throw moveErr;
              this.recordRemoteRefusal(rt, newRelPath, sameFolder ? "Rename" : "Move", moveErr);
              break;
            }
            await this.recordRenamedRecord(rt, action.record, newRelPath, newName, target.folderId);
            this.dropError(rt, oldRelPath);
            this.log(rt.pair.id, sameFolder
              ? `Renamed "${oldRelPath}" to "${newRelPath}" on the server`
              : `Moved "${oldRelPath}" to "${newRelPath}" on the server - no re-upload`);
            break;
          }
          case "delete-local": {
            const renamed = await this.renamedElsewhere(rt, action, () => (arrivedHere ??= { files: this.arrivals(rt) }).files);
            if (renamed) {
              otherActions.push(renamed);
              break;
            }
            // The plan judged the file as it was at scan time; downloads,
            // other actions and the user's own saves have run since. Look
            // again right before removing it: a file that no longer matches
            // its record is someone's newer work and is left alone (the next
            // cycle re-plans it, as an upload or a conflict). Unreadable is
            // not absent either.
            const check = await this.checkBeforeLocalDelete(rt, action.record);
            if (check === "unsafe") break; // ledgered by the check
            if (check === "unreadable") {
              this.log(rt.pair.id, `Kept "${action.record.localPath}" - it could not be read, so it was not removed`);
              break;
            }
            if (check === "changed") {
              this.log(rt.pair.id, `Kept "${action.record.localPath}" - it changed here after the server deleted it, so it was not removed`);
              break;
            }
            try {
              if (check === "unchanged") await this.removeLocalFile(rt, action.localPath);
              this.dropFile(rt, action.record.remoteId);
              this.dropError(rt, action.record.localPath);
              // The cumulative valve's memory (F21): the tracked set just
              // shrank by one, and the next cycle's share is judged with it.
              localDeletionLedger.record(rt.pair.id);
            } catch (error) {
              this.recordLocalDeletionFailure(rt, action.record.localPath, error);
            }
            break;
          }
          case "delete-remote": {
            // A refusal used to be swallowed here and the row dropped anyway,
            // so the cloud file (still there) read as new on the next cycle
            // and was re-uploaded: a delete that quietly undid itself. The
            // row is kept until the server actually deletes, and a refusal
            // already on the ledger is not asked again.
            const openErr = this.index.getError(rt.pair.id, action.record.localPath);
            if (openErr?.permanent) break;
            // The last gate for every planner (full, windowed, incremental,
            // push): a row whose file never reached this computer is a
            // download not yet made, never a deletion to mirror.
            const current = this.index.getFileById(rt.pair.id, action.remoteId) ?? action.record;
            const leftOverOf = this.leftOverOf(rt, current);
            if (!leftOverOf && neverMaterialisedLocally(current, openErr)) {
              this.recordDeletionNotSent(rt, action.record.localPath, openErr);
              break;
            }
            // The plan may be minutes old. If the root went away since (an
            // unplugged drive), stop the whole batch; if the file is back
            // (or cannot be read), it is not gone, so leave the server copy.
            const rootGone = await syncRootProblem(rt.pair.localPath);
            if (rootGone) throw new SyncRootUnavailableError(rootGone);
            if (!(await this.provenAbsent(rt, action.record.localPath))) {
              this.log(rt.pair.id, `Kept "${action.record.localPath}" on the server - it is on this computer again`);
              break;
            }
            if (await this.isInIcloud(rt, action.record.localPath)) break;
            if (leftOverOf) {
              this.forgetLeftOver(rt, current, leftOverOf);
              break;
            }
            try {
              await this.client.deleteFile(action.remoteId);
            } catch (delErr: any) {
              if (delErr.message === "SESSION_EXPIRED" || isRateLimitError(delErr)) throw delErr;
              this.recordRemoteRefusal(rt, action.record.localPath, "Delete", delErr);
              break;
            }
            this.dropFile(rt, action.remoteId);
            this.dropError(rt, action.record.localPath);
            console.log(`[sync] Deleted remote: ${action.record.localPath}`);
            break;
          }
          case "conflict": {
            if (await this.adoptIdenticalConflict(rt, action.conflict)) break;
            const along = this.moveOfHeldFile(rt, action.conflict);
            if (along) otherActions.push(along);
            else await this.raiseConflict(rt, action.conflict);
            break;
          }
        }

        // Save state periodically (not just at end of batch)
      } catch (err: any) {
        if (err.message === "SESSION_EXPIRED") throw err;
        if (err instanceof SyncRootUnavailableError) throw err;
        // Propagate rate limit errors to break out of the action loop
        if (isRateLimitError(err)) throw err;
        // The connection went away before the two versions could be compared.
        // The cycle after the outage plans it again, with all that is left.
        if (action.type === "conflict" && isOfflineError(err)) throw err;
        console.error(`[sync] Action ${action.type} failed:`, err.message);
        // Visible where the Sync page lists failed files, not only on the
        // console: a move or delete that did not happen is unsynced state.
        const relPath = actionRelPath(rt.pair.localPath, action);
        if (relPath) {
          const existing = this.index.getError(rt.pair.id, relPath);
          this.putError(rt, {
            filePath: relPath,
            error: `${actionLabel(action.type)} failed: ${err?.message ?? err}`,
            retryCount: (existing?.retryCount ?? 0) + 1,
            lastAttemptAt: Date.now(),
            permanent: false,
            kind: "other",
          });
        }
      }
    }
  }

  /**
   * Record a server-side rename or move we just made. The server bumped the
   * file's updated_at (and the response does not carry it), so the record is
   * refreshed from the server's own metadata; with the old timestamp the next
   * cycle would see a "remote change" and re-download, or raise a false
   * conflict. If the refetch fails the old values stay, which costs at most
   * that one redundant download. The local side stays as it was recorded: a
   * rename leaves the date alone, so any other date is an edit to be sent.
   */
  private async recordRenamedRecord(
    rt: PairRuntime, record: SyncFileRecord, newRelPath: string, newName: string, folderId: string | null,
  ): Promise<void> {
    const fresh = await this.client.getFileIntegrity(record.remoteId).catch((err: any) => {
      if (err?.message === "SESSION_EXPIRED") throw err;
      return null;
    });
    const sameBytes = !!fresh && fresh.version === record.remoteVersion && fresh.sizeBytes === record.remoteSizeBytes;
    this.index.transaction(() => {
      this.putFile(rt, {
        ...record,
        localPath: newRelPath,
        remoteName: newName,
        remoteFolderId: folderId,
        ...(sameBytes ? { remoteUpdatedAt: fresh!.updatedAt } : {}),
        syncedAt: Date.now(),
      });
      this.dropError(rt, newRelPath);
    });
  }

  /**
   * Whether the file here holds exactly the bytes of this server version: the
   * server's sha256 against the file's, read while it holds still. A match
   * brings what its record needs. Null when there is no telling: the server
   * never hashed that version, or the file moved or cannot be read.
   */
  private async compareContent(absPath: string, server: ServerVersion): Promise<ContentCheck> {
    const pre = await stat(longPath(absPath)).catch(() => null);
    if (!pre || !pre.isFile()) return null;
    if (pre.size !== server.sizeBytes) return { same: false };
    if (!server.contentHash && pre.size > 0) return null; // two empty files need no hash
    const digests = await hashFileDigests(absPath).catch(() => null);
    const post = digests ? await stat(longPath(absPath)).catch(() => null) : null;
    if (!digests || !post || post.size !== pre.size || post.mtimeMs !== pre.mtimeMs) return null;
    if (server.contentHash && digests.sha256 !== server.contentHash) return { same: false };
    return { same: true, size: pre.size, mtimeMs: pre.mtimeMs, md5: digests.md5 };
  }

  /** The file here is that server version: synced, with nothing to send or fetch. */
  private recordMatch(rt: PairRuntime, relPath: string, remote: ServerFile, server: ServerVersion, local: LocalCopy): void {
    this.putFile(rt, syncedRecord(relPath, remote, server, local));
    this.dropError(rt, relPath);
  }

  /** What the listing on this disk says about a server file. Upload-only pairs keep none. */
  private listedFile(rt: PairRuntime, remoteId: string): RemoteFileInfo | undefined {
    return rt.poller?.remoteStore()?.getFile(remoteId);
  }

  /** The server folder a file here belongs in, for a pair that keeps a listing but no folder rows. */
  private listedFolderOf(rt: PairRuntime, relPath: string): string | undefined {
    const parent = indexPathKey(dirname(relPath));
    for (const [id, path] of rt.poller?.remoteStore()?.folderPaths() ?? []) if (indexPathKey(path) === parent) return id;
    return undefined;
  }

  /**
   * The remote id of the folder at `parentRelPath`: its folder row, or, when
   * there is none, the listing's folder at that path, recorded as a row then.
   *
   * Folder rows are written when this device creates a folder on the server
   * and when the first sync seeds them from the listing. A folder another
   * device created later arrives through a delta poll and a download, and
   * neither wrote a row, so every upload or move into it waited for a folder
   * "not on the server yet" that was on the server all along (audit F22,
   * found by the fuzz harness: an edit of a downloaded file never uploaded).
   * The listing knows the folder; one scan of it per missing row is the cost.
   */
  private remoteFolderIdAt(rt: PairRuntime, parentRelPath: string): string | undefined {
    const row = this.index.getFolder(rt.pair.id, parentRelPath);
    if (row) return row.remoteId;
    const listing = rt.poller?.remoteStore();
    if (!listing) return undefined;
    const want = indexPathKey(parentRelPath);
    for (const [id, path] of listing.folderPaths()) {
      if (indexPathKey(path) !== want) continue;
      const dir = listing.folders.get(id);
      if (dir) this.putFolder(rt, { remoteId: id, remoteName: dir.name, remoteParentId: dir.parent_id, localPath: path, syncedAt: Date.now() });
      return id;
    }
    return undefined;
  }

  /**
   * A "conflict" whose two sides hold the same bytes is not one. The common
   * cases: a download landed (renamed into place) but the app quit or crashed
   * before flushLanded wrote its record, so the base still describes the old
   * version on both sides; or the same file was put here and on the server,
   * and no record ties the two together yet. A match (compareContent) records
   * the pair as synced instead of making a conflict copy.
   */
  private async adoptIdenticalConflict(
    rt: PairRuntime, conflict: SyncConflict,
    /** What the server holds, when the caller has just asked. */
    known?: ServerVersion,
  ): Promise<boolean> {
    if (conflict.localSizeBytes !== conflict.remoteSizeBytes) return false;
    const record = this.index.getFileById(rt.pair.id, conflict.remoteId);
    const listed = record ? undefined : this.listedFile(rt, conflict.remoteId);
    if (!record && !listed) return false;
    let server: ServerVersion | null = known ?? null;
    if (!server) {
      // It has another size by now: no need to ask.
      if ((await this.statOrNull(conflict.localPath))?.size !== conflict.remoteSizeBytes) return false;
      try {
        server = await this.client.getFileIntegrity(conflict.remoteId);
      } catch (err: any) {
        // A lost connection is no answer, least of all "another file".
        if (err?.message === "SESSION_EXPIRED" || isRateLimitError(err) || isOfflineError(err)) throw err;
        return false;
      }
    }
    const found = server ? await this.compareContent(conflict.localPath, server) : null;
    if (!server || !found?.same) return false;
    const relPath = toRelPath(rt.pair.localPath, conflict.localPath);
    this.recordMatch(rt, relPath, {
      id: conflict.remoteId, name: conflict.remoteName,
      folder_id: record ? record.remoteFolderId : listed!.folder_id,
      updated_at: conflict.remoteUpdatedAt,
      current_version: record?.remoteVersion ?? listed!.current_version,
    }, server, found);
    this.clearSensitiveRefusal(rt, relPath);
    this.conflicts.removePath(rt.pair.id, conflict.localPath);
    this.log(rt.pair.id, `"${relPath}" already matches the server - recorded it as synced`);
    return true;
  }

  /**
   * An upload the server refused because its file moved on. What it holds now
   * is looked at first: the base record still describes the version before
   * (the card would show the wrong size and date), and when only the answer
   * of an earlier upload was lost, the newer version is this very file.
   */
  private async settleRefusedUpload(rt: PairRuntime, conflict: SyncConflict): Promise<void> {
    let meta: ServerVersion | null = null;
    try {
      meta = await this.client.getFileIntegrity(conflict.remoteId);
    } catch (err: any) {
      if (err?.message === "SESSION_EXPIRED" || isRateLimitError(err)) throw err;
    }
    if (meta) {
      conflict = {
        ...conflict,
        remoteSizeBytes: meta.sizeBytes,
        remoteUpdatedAt: Number.isFinite(meta.updatedAt) ? meta.updatedAt : conflict.remoteUpdatedAt,
      };
      if (await this.adoptIdenticalConflict(rt, conflict, meta)) return;
    }
    await this.raiseConflict(rt, conflict);
  }

  /**
   * Register a conflict and, for keep-both pairs, resolve it on the spot.
   *
   * Raised by the reconciler (which re-runs every poll and re-reaches the
   * same conclusion until the user resolves it) and by an upload the server
   * refused with 409 version_conflict. Re-adding the same file would stack an
   * identical card every 30 seconds, so the first one is kept - it holds the
   * earliest detectedAt, and resolution acts on the path, not on the card.
   *
   * keep-both resolves itself: the local version is renamed to a conflict
   * copy and uploaded alongside, and the server's version comes back down to
   * the original path on the next cycle. A pair that only uploads keeps the
   * local file where it is instead (copyServerVersionAside). Waiting for the
   * user to click would leave the two versions diverging in the meantime, and
   * the whole point of keep-both is that neither is thrown away. What happened
   * is reported as a notice, so the second file is never a mystery.
   */
  private async raiseConflict(rt: PairRuntime, conflict: SyncConflict): Promise<void> {
    if (!this.conflicts.add(conflict)) return; // already listed for this path
    this.emit("conflict-detected", conflict);
    console.log(`[sync] Conflict detected: ${conflict.remoteName}`);

    if ((rt.pair.conflictStrategy || "keep-both") === "keep-both") {
      const original = basename(conflict.localPath);
      // Keep-both moves the local file aside and then pulls the server copy
      // to its name. A pull this pair refuses would leave the local file
      // renamed and nothing in its place, so the card stays for the user
      // (keeping the local version still works) and nothing is moved. A pair
      // that only uploads pulls nothing here.
      const conflictRelPath = toRelPath(rt.pair.localPath, conflict.localPath);
      const sensitive = isUploadOnly(rt.pair) ? null : this.sensitiveWriteRefusal(rt, conflictRelPath, false);
      if (sensitive) {
        this.recordSensitiveRefusal(rt, conflictRelPath, sensitive);
        await this.sendLaterEdit(rt, conflict, conflictRelPath);
        return;
      }
      const autoKey = `${conflict.pairId}\0${conflict.localPath}`;
      const now = Date.now();
      if (!mayAutoKeepBoth({ fileName: original, lastAutoAt: this.autoKeptBothAt.get(autoKey), now })) {
        // Looping, not converging: leave the card in Issues for the user.
        this.addNotice(rt, "conflict-copy",
          `Some files keep coming back as conflicts, so automatic conflict copies are paused for them. Resolve them in Issues.`);
        this.log(rt.pair.id, `Left "${original}" for you to resolve - it was already a conflict copy or was just kept-both`);
        return;
      }
      for (const [key, at] of this.autoKeptBothAt) {
        if (now - at >= AUTO_KEEP_BOTH_COOLDOWN_MS) this.autoKeptBothAt.delete(key);
      }
      this.autoKeptBothAt.set(autoKey, now);
      let sendError: any = null;
      try {
        await this.resolveConflict(conflict.id, "keep-both");
      } catch (err: any) {
        const fatal = err?.message === "SESSION_EXPIRED" || isRateLimitError(err);
        if (this.conflicts.hasPath(conflict.pairId, conflict.localPath)) {
          // Nothing was done. A signed-out or rate-limited moment is not a
          // question for the user: the cycle ends here and the next one finds
          // the conflict again. Anything else stays on the card.
          if (fatal) {
            this.conflicts.remove(conflict.id);
            this.autoKeptBothAt.delete(autoKey);
            this.emitStatus();
            throw err;
          }
          console.error(`[sync] Automatic conflict copy failed for ${original}:`, err?.message ?? err);
          this.log(rt.pair.id, `Could not keep both versions of "${original}": ${err?.message ?? err}. Resolve it in Issues.`);
          return;
        }
        // Both versions are safe; only sending the local one failed. Left to
        // the caller where the file is the one it was sending; the copy of a
        // two-way pair is listed already.
        if (fatal || isUploadOnly(rt.pair)) sendError = err;
      }
      this.addNotice(rt, "conflict-copy",
        `"${original}" was changed in two places. Both versions were kept - look for a "conflict copy" beside it and delete the one you do not want.`);
      this.log(rt.pair.id, `Kept both versions of "${original}" - it changed here and on the server`);
      if (sendError) throw sendError;
    }
  }

  /**
   * The keep-both of a pair that only uploads. This computer is the source
   * there, so its file keeps the name, and the server's file its links,
   * comments and versions; what the server holds is copied beside it, on the
   * server. Nothing is fetched and nothing here is renamed: a mirror would
   * read the rename as a deletion and send it.
   */
  private async copyServerVersionAside(rt: PairRuntime, conflict: SyncConflict, relPath: string): Promise<void> {
    const { pair } = rt;
    const theirs = await this.client.getFileIntegrity(conflict.remoteId);
    if (!theirs) throw new Error("File not found");
    const record = this.index.getFileById(pair.id, conflict.remoteId);
    const folderId = record ? record.remoteFolderId : pair.remoteFolderId;
    // Named after the moment that version was saved. Asked again after a lost
    // answer it is the same name, so a retry finds its copy instead of
    // leaving another one.
    const at = theirs.updatedAt > 0 ? new Date(theirs.updatedAt * 1000) : new Date();
    const taken = new Set<string>();
    let name: string;
    for (;;) {
      name = conflictCopyName({
        fileName: record?.remoteName ?? conflict.remoteName, at, device: "", taken: (candidate) => taken.has(candidate),
      });
      const { status, data } = await this.client.requestJson(`/api/files/${encodeURIComponent(conflict.remoteId)}/copy`, {
        method: "POST", body: { folder_id: folderId, name },
      });
      if (status >= 200 && status < 300 && data?.ok) break;
      if (status !== 409 || taken.size >= CONFLICT_COPY_NAMES) {
        throw new RemoteRefusedError(data?.error || `The server could not copy the file (HTTP ${status})`, status);
      }
      if (await this.serverHoldsCopy(rt, folderId, name, theirs)) break;
      taken.add(name);
    }
    // The version above is safe now, so the local file may follow it. The
    // local side of the record stays the old one and the hashes go: until the
    // upload is through, every pass must still see an edit to send.
    if (record) {
      this.putFile(rt, {
        ...record,
        remoteSizeBytes: theirs.sizeBytes,
        remoteUpdatedAt: Number.isFinite(theirs.updatedAt) ? theirs.updatedAt : record.remoteUpdatedAt,
        remoteVersion: Number.isFinite(theirs.version) ? theirs.version : record.remoteVersion,
        contentHash: undefined,
        listed: undefined,
      });
    }
    this.log(pair.id, `Kept the server's version of "${relPath}" beside it on the server, as "${name}"`);
  }

  /** Whether the file with this name on the server is `theirs`, byte for byte. */
  private async serverHoldsCopy(rt: PairRuntime, folderId: string | null, name: string, theirs: ServerVersion): Promise<boolean> {
    if (!theirs.contentHash) return false;
    const held = await this.client.findFileInFolder(rt.pair.workspaceId, folderId, name, theirs.sizeBytes);
    const meta = held ? await this.client.getFileIntegrity(held.id) : null;
    return meta?.contentHash === theirs.contentHash;
  }

  /**
   * "Keep the server's version" where no later cycle would bring it: a pair
   * that only uploads fetches nothing, and without a base record the next
   * cycle finds the same conflict again. It is fetched on the spot, and the
   * local file goes to the trash only when the whole download is here.
   */
  private async takeServerVersion(rt: PairRuntime, conflict: SyncConflict, relPath: string): Promise<void> {
    const theirs = await this.client.getFileIntegrity(conflict.remoteId);
    if (!theirs) throw new Error("File not found");
    const record = this.index.getFileById(rt.pair.id, conflict.remoteId);
    const listed = this.listedFile(rt, conflict.remoteId);
    const updatedAt = Number.isFinite(theirs.updatedAt) ? theirs.updatedAt : conflict.remoteUpdatedAt;
    const file: RemoteFileInfo = {
      id: conflict.remoteId,
      name: listed?.name ?? record?.remoteName ?? conflict.remoteName,
      folder_id: listed ? listed.folder_id : record ? record.remoteFolderId : rt.pair.remoteFolderId,
      size_bytes: theirs.sizeBytes,
      mime_type: "",
      extension: null,
      region: rt.pair.region,
      updated_at: updatedAt,
      current_version: Number.isFinite(theirs.version) ? theirs.version : record?.remoteVersion ?? 1,
      source_modified_at: listed?.updated_at === updatedAt ? listed.source_modified_at : undefined,
    };
    await this.ensureDiskSpace(rt.pair.localPath, file.size_bytes);
    await this.downloadRemoteFile(rt, file, conflict.localPath, relPath, async () => {
      // Between the trash and the finished rename the path is empty. A row
      // that says "never confirmed here" cannot be read as a deletion to
      // mirror, whatever happens in between.
      if (record) this.putFile(rt, { ...record, localMtimeMs: 0, onDisk: false });
      await this.removeLocalFile(rt, conflict.localPath);
    });
    // The record describes the file exactly, so the watcher needs no silence
    // for it: the next edit is sent like any other.
    this.recentDownloads.delete(absKey(conflict.localPath));
    this.dropError(rt, relPath);
  }

  // ── Initial scan: upload all local files not yet tracked ──────────

  /**
   * Whether the server still has sync enabled for this folder. When it was
   * switched off, or nothing gets through now (signed out, a rate limit,
   * maintenance, no connection), the pair is stopped here and the caller has
   * nothing left to do. Any other failure is no answer: the run goes on and
   * meets the cause itself.
   */
  private async syncStillEnabled(rt: PairRuntime): Promise<boolean> {
    if (!rt.pair.remoteFolderId) return true;
    try {
      if (await this.client.getFolderSyncFlag(rt.pair.remoteFolderId)) return true;
      console.log("[sync] Sync disabled from web for pair:", rt.pair.id);
      this.setError(rt, DISABLED_ON_WEB_MESSAGE);
      rt.localDirty = true; // unwatched from here on
      await rt.watcher?.stop();
      rt.poller?.stop();
      this.emitStatus();
      return false;
    } catch (err) {
      if (!endsTheRun(err)) return true;
      this.failRun(rt, err);
      this.emitStatus();
      return false;
    }
  }

  /**
   * A request about one file failed. Maintenance, or a server that does not
   * answer at all, is about every file: the run ends, the pair says so and goes
   * on by itself. When only this one connection broke, the file gets its row.
   */
  private async stopIfUnreachable(rt: PairRuntime, err: unknown): Promise<void> {
    if (err instanceof MaintenanceError) throw err;
    if (!isOfflineError(err)) return;
    try {
      await this.client.getWorkspaceRegion(rt.pair.workspaceId);
    } catch (reason) {
      if (endsTheRun(reason)) throw reason;
    }
  }

  private async runInitialScan(pairId: string): Promise<void> {
    const rt = this.runtimes.get(pairId);
    // Also bail while stopped or paused: a trigger racing a logout/pause
    // must not flip the pair back to "syncing" mid-teardown.
    if (!rt || this.stopped || isParked(rt) || isDownloadOnly(rt.pair)) return;
    if (rt.syncing) {
      this.oweScan(rt); // the walk under way may be past what this is about
      return;
    }
    console.log("[sync] runInitialScan:", pairId);

    rt.statusText = "Connecting to server...";
    this.emitStatus();
    if (!(await this.syncStillEnabled(rt))) return;
    // Asked again: the wait above is long enough to pause the pair or to start
    // another run of it.
    if (!this.isCurrent(rt) || isParked(rt)) return;
    if (rt.syncing) {
      this.oweScan(rt);
      return;
    }

    rt.syncing = true;
    rt.status = "syncing";
    rt.queuedOverflow = false; // this is the scan that was owed
    rt.queuedSync = rt.queuedEvents.size > 0;
    this.beginSyncCycle(rt);
    this.emitStatus();

    try {
      const rootProblem = await syncRootProblem(rt.pair.localPath);
      if (rootProblem) throw new SyncRootUnavailableError(rootProblem);
      // Work left over from a previous run is already decided. Execute it
      // before walking: re-planning half a million files to reach conclusions
      // that are sitting in the queue is exactly the waste this avoids. That
      // goes for a run of this session that failed half way, too: left
      // "running", its batch would be sent once more after the next start.
      this.index.resetRunningOps(pairId, Date.now());
      const pending = this.index.countOpsByState(pairId, "pending");
      if (pending > 0) {
        this.log(pairId, `Resuming ${pending.toLocaleString()} operation(s) from the last run`);
        rt.phase = "transferring";
        rt.statusText = `Resuming ${pending.toLocaleString()} operations...`;
        this.emitStatus();
        await this.drainOps(rt, () => true);
      }
      await this.scanAndUpload(rt);

      // If the pair was paused/stopped while we were scanning, don't
      // overwrite its status or start the watcher - just bail out.
      if (this.stopped || (rt.status as SyncPairStatus) === "paused") {
        return;
      }

      // Batch-set sync flags for all uploaded files (instead of per-file API calls)
      await this.flushSyncFlags();
      await this.forgetGoneFolders(rt);
      this.finishRun(rt);
      rt.totalFilesInBatch = 0;
      rt.completedFilesInBatch = 0;
      rt.totalBytesInBatch = 0;
      rt.completedBytesInBatch = 0;
      rt.batchStartedAt = 0;
      rt.phase = null;
      rt.scannedFiles = 0;
      // Prune stale file errors older than 7 days to prevent unbounded growth
      this.pruneStaleErrors(rt);
      await this.dropErrorsOfGonePaths(rt);
      rt.scannedFolders = 0;
      rt.statusText = "";
      this.putPairMeta(rt, { lastFullSyncAt: Date.now() });
      this.log(pairId, "Sync complete");
    } catch (err: any) {
      // If paused/stopped during sync, don't set error state
      if (this.stopped || (rt.status as SyncPairStatus) === "paused") {
        return;
      }
      console.error("[sync] Initial scan failed:", pairId, err.message);
      this.oweScan(rt);
      this.failRun(rt, err);
    } finally {
      // Reset batch counters unless rate-limited (will resume later).
      // Cast needed because TS narrows rt.status from the try/catch branches
      // but pauseForRateLimit sets it to "rate-limited" externally.
      if ((rt.status as SyncPairStatus) !== "rate-limited") {
        rt.totalFilesInBatch = 0;
        rt.completedFilesInBatch = 0;
        rt.totalBytesInBatch = 0;
        rt.completedBytesInBatch = 0;
        rt.batchStartedAt = 0;
        rt.phase = null;
        rt.scannedFiles = 0;
        rt.scannedFolders = 0;
        rt.statusText = "";
      }
      this.endRun(rt);
      // The watcher is deferred from startPair() to here, to avoid walking the
      // tree twice at once. A scan that failed needs it just as much.
      this.ensureLive(rt);
      if (isUploadOnly(rt.pair)) this.replayQueued(rt);
      else this.requestQueuedReconcile(rt);
    }
  }

  /** Whether the file is exactly the one its record says was synced. */
  private async isRecordedAsIs(rt: PairRuntime, absPath: string, relPath: string): Promise<boolean> {
    const record = this.index.getFileByPath(rt.pair.id, relPath);
    if (!record || isAdoptedRecord(record)) return false;
    const s = await this.statOrNull(absPath);
    return s !== null && s.size === record.localSizeBytes && s.mtimeMs === record.localMtimeMs
      && (record.localCtimeMs == null || s.ctimeMs === record.localCtimeMs);
  }

  /** Upload pairs: a full scan is wanted as soon as a run of the pair works. */
  private oweScan(rt: PairRuntime): void {
    rt.queuedOverflow = true;
    rt.queuedSync = true;
  }

  /**
   * Upload pairs: a run is over, so start on what was asked for meanwhile.
   * The watcher's events first, one by one, so deletions and moves are
   * honoured; then the full scan, if there were too many events to keep, some
   * were lost, or a run that failed left work behind.
   */
  private replayQueued(rt: PairRuntime): void {
    if (!rt.queuedSync || !this.isCurrent(rt) || rt.status !== "idle") return;
    const events = [...rt.queuedEvents.values()];
    rt.queuedEvents.clear();
    if (events.length > 0) {
      rt.queuedSync = rt.queuedOverflow; // the scan, if owed, after these
      this.handleLocalChanges(rt.pair.id, events);
    } else {
      rt.queuedSync = false;
      rt.queuedOverflow = false;
      this.runInitialScan(rt.pair.id);
    }
  }

  /** Files a push scan walks before it decides about them; matches
   *  MANIFEST_BATCH in uploadSmallFiles. */
  private scanWindow = 5000;

  private async scanAndUpload(rt: PairRuntime): Promise<void> {
    // The base tree is read through the index (baseViewFor), not the in-memory
    // maps - this method no longer needs rt.state at all.
    const { pair } = rt;

    // NOTE: no disk-space check here - this is the UPLOAD path and uploads
    // don't consume local disk. Backing up from a nearly-full disk must work.
    // Disk space is guarded on the download paths via ensureDiskSpace().

    // Read before the pre-population below: rows seeded from a snapshot carry
    // no hash, so they could never prove a rename anyway.
    const indexEmptyAtStart = this.index.countFiles(pair.id) === 0;
    /**
     * Rename detection (see rename-candidates.ts). The walk stamps every
     * tracked row it finds with this generation, and each window's rename
     * candidates are held here instead of planned; they are paired once the
     * walk is over, against the rows it did not see. Bounded: past
     * MAX_HELD_RENAME_CANDIDATES the rest are planned as ordinary uploads
     * (a missed rename costs one upload, never data).
     */
    const scanGen = indexEmptyAtStart ? 0 : this.index.nextScanGen(pair.id);
    const heldCandidates = new Map<string, LocalFile>();
    const candidateSizes = new Map<number, boolean>();

    // Pre-populate state from remote if empty (reinstall / fresh pair)
    try {
      await this.prePopulateStateFromRemote(rt);
    } catch (err) {
      if (endsTheRun(err)) throw err; // no upload would get through either
      // Continue with empty state - files will be uploaded as new (safe, just slower)
    }

    // Phase 1: Walk the tree and collect files + new directories.
    // No API calls during the walk itself - just filesystem reads. Yields to
    // the event loop every YIELD_INTERVAL entries to prevent blocking UI/IPC.
    //
    // Windowed draining: these arrays are flushed (folders created, hashes
    // checked, files uploaded) every scanWindow files instead of after the
    // whole walk. Materializing the entire tree first meant 500K-entry arrays
    // held for hours - the 2026-08-20 stress test's OOM. DFS order guarantees
    // a file's ancestor folders were discovered no later than the file
    // itself, so per-window folder creation preserves the parent-before-child
    // invariant the manifest phase depends on.
    const YIELD_INTERVAL = 200;
    const STAT_BATCH_SIZE = 50;
    const MAX_WALK_DEPTH = 50; // matches reconciler.ts MAX_FOLDER_DEPTH
    // The walk only OBSERVES: it collects what is on disk into a window and
    // decides nothing. What to do about each file is the planner's call, made
    // once per window in drainWindow.
    const windowFiles = new Map<string, LocalFile>();
    const windowFolders = new Set<string>();
    const windowAbsPaths = new Map<string, string>();
    let walkCount = 0;
    let deniedDirs = 0;
    let symlinksSkipped = 0;
    let depthSkipped = 0;
    // Running totals for the scan-complete log - the arrays above are cleared
    // every window, so they can't be counted at the end anymore.
    const totals = { new: 0, modified: 0, verify: 0, folders: 0 };

    // ── Scanning phase: walk the tree, report discovered counts to the UI ──
    rt.phase = "scanning";
    // Fresh scan, fresh skip report - the pieces (too-large files, unreadable
    // folders, symlinks) re-add themselves below if they still apply.
    rt.notices.delete("files-skipped");
    rt.scannedFiles = 0;
    rt.scannedFolders = 0;
    rt.statusText = "Scanning local files...";
    this.log(pair.id, "Scanning local folder for changes...");
    this.emitStatus();

    // Excluded entries are LOGGED, not silently dropped - a sync that quietly
    // leaves folders behind reads as data loss. Individually up to the cap
    // (a node_modules-heavy tree can skip thousands), then summarized.
    const MAX_SKIP_LOGS = 30;
    let skipsLogged = 0;
    let skipsTotal = 0;
    const logSkip = (relPath: string, isDir: boolean, reason: string): void => {
      skipsTotal++;
      if (skipsLogged >= MAX_SKIP_LOGS) return;
      skipsLogged++;
      this.log(pair.id, `Skipped ${isDir ? "folder" : "file"} "${relPath}" - ${reason}`);
    };

    // Set when the executor below failed (a rate limit, an expired session):
    // nothing empties the queue any more, so the walk is over as well.
    let failure: { err: unknown } | null = null;
    const over = (): boolean => this.stopped || (rt.status as SyncPairStatus) === "paused" || failure !== null;

    // Flush the current window: create the folders discovered so far, hash
    // the maybe-changed files, then upload. Called mid-walk whenever the
    // window fills, and once after the walk for the final partial window.
    const drainWindow = async (): Promise<void> => {
      if (over()) return;
      if (windowFiles.size === 0 && windowFolders.size === 0) return;

      // Snapshot and clear first, so the walk can keep filling the next window
      // while this one is decided and uploaded.
      const files = new Map(windowFiles);
      const folders = new Set(windowFolders);
      windowFiles.clear();
      windowFolders.clear();
      windowAbsPaths.clear();

      // Rename candidates: a local file with no base record whose SIZE matches
      // hashed base rows. They are held, not planned, until the walk is over
      // (see heldCandidates): only then is it known which tracked rows the
      // walk did not find, and only those can have moved. The hash is what
      // lets the planner turn a 2 GB rename into a server-side move instead
      // of a 2 GB upload. Every path in the window is stamped as seen first.
      // A first sync (empty index at scan start) has nothing to match: every
      // row in the index was written by this very scan, at a path the scan
      // has already seen, so the step is skipped outright.
      // The window's rows are read ONCE, by the stamp itself (UPDATE ...
      // RETURNING), and that one read answers the candidate check, the state
      // repair and the planner's path lookups.
      const keys = [...files.keys()];
      const rowsAt = indexEmptyAtStart
        ? this.groupByKey(this.index.listFilesAtPathKeys(pair.id, keys.map(indexPathKey)))
        : this.index.stampScanGenRows(pair.id, keys, scanGen);
      // A window key with no row is known to have none (no second lookup).
      for (const k of keys) { const pk = indexPathKey(k); if (!rowsAt.has(pk)) rowsAt.set(pk, []); }
      if (!indexEmptyAtStart) {
        const windowIdx = {
          getFileByPath: (_pairId: string, key: string) => rowsAt.get(indexPathKey(key))?.[0],
          countHashedFilesBySize: (pairId: string, size: number, limit: number) => this.index.countHashedFilesBySize(pairId, size, limit),
        };
        for (const key of selectRenameCandidates(windowIdx, pair.id, files, { sizeMemo: candidateSizes })) {
          if (heldCandidates.size >= MAX_HELD_RENAME_CANDIDATES[this.budget.tier]) break;
          heldCandidates.set(key, files.get(key)!);
          files.delete(key);
        }
      }
      await this.planAndEnqueueScanWindow(rt, files, folders, new Set<string>(), totals, rowsAt);

      // Wait here if the executors are behind. This is not a stall: it means
      // uploads are running at full speed, which is the only way to reach the
      // high-water mark.
      const bp = this.backpressure(rt);
      if (bp.paused) {
        this.markProgress(rt, `Scanned ${rt.scannedFiles.toLocaleString()} files - waiting for uploads to catch up`);
        this.emitStatus();
        await bp.waitUntilDrained();
      }
    };

    const walk = async (dir: string, depth: number): Promise<void> => {
      if (over()) return;
      // Bind-mount / hardlinked-directory cycles recurse forever without a
      // cap; the reconciler and chokidar both stop at 50, the push walk
      // didn't.
      if (depth > MAX_WALK_DEPTH) { depthSkipped++; return; }
      let entries;
      // An unreadable directory is COUNTED now, not silently dropped - a sync
      // that quietly leaves whole subtrees behind reads as data loss (the
      // /usr stress test produced a silently truncated backup).
      try { entries = await readdir(longPath(dir), { withFileTypes: true }); } catch { deniedDirs++; return; }

      const fileEntries: { absPath: string; relPath: string }[] = [];

      for (const entry of entries) {
        const absPath = join(dir, entry.name);
        const relPath = toRelPath(pair.localPath, absPath);

        // A crashed download's temp file: removed here, during the walk the
        // scan makes anyway, instead of by a second full walk at pair start.
        if (entry.isFile() && isSyncTempFile(entry.name)) {
          await removeStaleSyncTemp(absPath);
          continue;
        }

        const skipReason = ignoreReason(entry.name, entry.isDirectory(), pair.excludedPatterns, absPath, false, relPath);
        if (skipReason) {
          // Internal temp markers and transient editor artifacts churn
          // constantly and are nobody's decision - only user-visible
          // exclusions (patterns, virtual filesystems) belong in Activity.
          if (/^(excluded|virtual|iCloud)/.test(skipReason)) {
            logSkip(relPath, entry.isDirectory(), skipReason);
          }
          continue;
        }

        if (entry.isDirectory()) {
          // Observed, not judged: the planner decides which of these the
          // server is missing.
          windowFolders.add(relPath);
          rt.scannedFolders++;
          if (++walkCount % YIELD_INTERVAL === 0) {
            this.markProgress(rt, `Scanned ${rt.scannedFiles.toLocaleString()} local files, ${rt.scannedFolders.toLocaleString()} folders...`);
            this.emitStatus();
            await new Promise<void>(r => setImmediate(r));
          }
          await walk(absPath, depth + 1);
        } else if (entry.isFile()) {
          fileEntries.push({ absPath, relPath });
        } else if (entry.isSymbolicLink()) {
          // Symlinks are never followed - but count them so the scan summary
          // can say so instead of silently omitting them from the backup.
          symlinksSkipped++;
        }
        // Sockets, FIFOs, device nodes, and FUSE/snap entries that misreport
        // their type are silently skipped.
      }

      for (let i = 0; i < fileEntries.length; i += STAT_BATCH_SIZE) {
        const batch = fileEntries.slice(i, i + STAT_BATCH_SIZE);
        const stats = await Promise.all(
          batch.map(f => stat(longPath(f.absPath)).catch(() => null)),
        );
        for (let j = 0; j < batch.length; j++) {
          const s = stats[j];
          // Skip non-regular files (dirs, symlinks, sockets, FIFOs)
          // and files with bogus sizes (Linux /proc, /sys report TB+ sizes)
          if (!s || !s.isFile() || s.size > 100 * 1024 * 1024 * 1024) continue;
          const { relPath, absPath } = batch[j];
          rt.scannedFiles++;
          windowFiles.set(relPath, { relPath, sizeBytes: s.size, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs });
          windowAbsPaths.set(relPath, absPath);
        }
        // Yield between stat batches
        if (++walkCount % YIELD_INTERVAL === 0) {
          await new Promise<void>(r => setImmediate(r));
        }
        // Window full - decide and upload it before scanning further.
        if (windowFiles.size >= this.scanWindow) await drainWindow();
      }
    };

    // The executors run alongside the walk: transfers start on the first
    // window instead of waiting for the whole tree to be enumerated.
    let scanFinished = false;
    // The failure is noted the moment it happens. Left to the `await` after
    // the walk it was an unhandled rejection until then, which ends the whole
    // engine process, or a walk that waited for ever on a full queue.
    const executor = this.drainOps(rt, () => scanFinished).catch((err) => {
      failure = { err };
      this.backpressure(rt).release();
    });

    try {
      await walk(pair.localPath, 0);
      // Final partial window.
      await drainWindow();
      // The held rename candidates, now that the walk is over.
      if (heldCandidates.size > 0 && !over()) {
        // Only a walk that read every folder may call an unseen row missing.
        const complete = deniedDirs === 0 && depthSkipped === 0;
        const confirmedMissing = await this.pairHeldRenames(rt, heldCandidates, complete ? scanGen : null);
        if (!over()) await this.planAndEnqueueScanWindow(rt, heldCandidates, new Set<string>(), confirmedMissing, totals);
        heldCandidates.clear();
      }
    } finally {
      scanFinished = true;
      // Never leave the executor waiting on a scan that threw.
      this.backpressure(rt).release();
      // A scan that threw is not over before its transfers are, or the next
      // one would send the same files beside them.
      await executor;
    }
    if (failure) throw (failure as { err: unknown }).err;

    if (skipsTotal > skipsLogged) {
      this.log(pair.id, `Skipped ${(skipsTotal - skipsLogged).toLocaleString()} more excluded entries this scan (see the pair's excluded patterns)`);
    }
    this.log(pair.id, `Scan complete: ${totals.new.toLocaleString()} new, ${totals.modified.toLocaleString()} modified, ${totals.verify.toLocaleString()} verified, ${totals.folders.toLocaleString()} new folders`);
    if (totals.new + totals.modified + totals.verify === 0) {
      this.log(pair.id, "Everything up to date - nothing to upload");
    }

    // Surface what the walk could NOT back up. An unreadable directory or a
    // skipped symlink used to vanish without a trace, so the user believed
    // the tree was fully synced (the /usr stress test was silently
    // truncated).
    // With the transfer work finished, spend a little idle time giving older
    // files the content hash they never got. Without this, dedup and rename
    // detection would only ever cover files uploaded after this shipped -
    // unchanged files never re-upload, so nothing else would fill them in.
    this.enqueueHashBackfill(rt);

    if (deniedDirs > 0 || symlinksSkipped > 0 || depthSkipped > 0) {
      const parts: string[] = [];
      if (deniedDirs > 0) parts.push(`${deniedDirs.toLocaleString()} folders couldn't be read (permission denied)`);
      if (symlinksSkipped > 0) parts.push(`${symlinksSkipped.toLocaleString()} symbolic links were skipped`);
      if (depthSkipped > 0) parts.push(`${depthSkipped.toLocaleString()} folders were deeper than ${MAX_WALK_DEPTH} levels`);
      const message = `Not everything was synced: ${parts.join(", ")}.`;
      this.log(pair.id, message);
      // Merge with a too-large-files notice raised mid-scan (same kind key).
      const existing = rt.notices.get("files-skipped");
      this.addNotice(rt, "files-skipped", existing ? `${existing.message} ${message}` : message);
    }
  }

  /**
   * Executes queued ops until the queue is empty and the scan has finished.
   * Runs concurrently with the walk, which is what lets uploads start while
   * the rest of the tree is still being enumerated.
   */
  private async drainOps(rt: PairRuntime, scanDone: () => boolean): Promise<void> {
    const pairId = rt.pair.id;
    while (!this.stopped && (rt.status as SyncPairStatus) !== "paused") {
      const batch = this.index.popPendingOps(pairId, OPS_BATCH, Date.now());
      if (batch.length === 0) {
        if (scanDone()) return;
        await new Promise<void>((r) => setTimeout(r, 50));
        continue;
      }
      try {
        await this.executeQueuedOps(rt, batch);
      } finally {
        // Release the scanner even if the batch threw, or a failed upload
        // would park the walk forever.
        this.backpressure(rt).remove(batch.length);
        this.refreshQueueProgress(rt);
        this.maybeSweepDoneOps();
        this.emitStatus();
      }
    }
  }

  /**
   * Run one claimed batch. Folders first (a file's parent must exist before
   * its manifest entry), then content checks, then transfers.
   */
  private async executeQueuedOps(rt: PairRuntime, batch: QueuedOp[]): Promise<void> {
    const pair = rt.pair;
    const absOf = (relPath: string): string => join(pair.localPath, relPath);
    const now = (): number => Date.now();
    // The queue outlives the app, so an op may be older than the reason to
    // leave its file out. It is retired unsent.
    const leftOut = pathIgnoreTest(pair.localPath, pair.excludedPatterns);
    const entries: { queued: QueuedOp; op: PlanOp }[] = [];
    for (const queued of batch) {
      const op = queued.payload as PlanOp;
      if (leftOut("toRelPath" in op ? op.toRelPath : op.relPath, op.kind === "create-remote-folder")) this.index.completeOp(queued.id, now());
      else entries.push({ queued, op });
    }

    const folderEntries = entries.filter((e) => e.op.kind === "create-remote-folder");
    if (folderEntries.length > 0) {
      const relPaths = folderEntries.map((e) => (e.op as Extract<PlanOp, { kind: "create-remote-folder" }>).relPath);
      await this.createNewFolders(rt, relPaths);
      // One transaction for the batch: at synchronous=FULL each autocommitted
      // completeOp was an fsync of its own.
      this.index.transaction(() => {
        for (const e of folderEntries) this.index.completeOp(e.queued.id, now());
      });
    }

    // check-content: read the file, then either drop it (bytes unchanged, adopt
    // the mtime they were read at) or promote it to an upload. A crash between
    // the two loses nothing: the record is still the old one, so the next scan
    // asks again.
    const checkEntries = entries.filter((e) => e.op.kind === "check-content");
    const promoted: UploadEntry[] = [];
    if (checkEntries.length > 0) {
      // The whole batch goes to hashCandidates at once, so its bounded pool
      // actually runs in parallel (one call per entry ran them one by one),
      // and the outcomes are written in one transaction.
      const orphaned: number[] = [];
      const needs: (NeedsHashEntry & { opId: number })[] = [];
      for (const e of checkEntries) {
        const op = e.op as Extract<PlanOp, { kind: "check-content" }>;
        const absPath = absOf(op.relPath);
        const record = this.index.getFileById(pair.id, op.baseRemoteId);
        // Or settled since: a run that was cut short leaves its queue, and the
        // scan after it finds the same files again.
        if (!record || (await this.isRecordedAsIs(rt, absPath, op.relPath))) { orphaned.push(e.queued.id); continue; }
        needs.push({ absPath, relPath: op.relPath, sizeBytes: op.sizeBytes, record, opId: e.queued.id });
      }
      const { unchanged, failure } = await this.hashCandidates(rt, needs, promoted);
      const changed = new Set(promoted.map((u) => u.relPath));
      this.index.transaction(() => {
        for (const id of orphaned) this.index.completeOp(id, now());
        for (const n of needs) {
          if (unchanged.has(n.relPath)) {
            const record = unchanged.get(n.relPath);
            this.index.completeOp(n.opId, now(), () => {
              if (record) this.index.upsertFile(pair.id, record);
              // It was never synced from here before, so whatever kept it from
              // being sent is over.
              if (record && isAdoptedRecord(n.record)) this.dropError(rt, n.relPath);
            });
          } else if (changed.has(n.relPath)) {
            // With no upload to follow right now, the finding is kept instead.
            this.index.completeOp(n.opId, now(), () => {
              if (failure) this.index.enqueueOps(pair.id, [{ kind: "upload-update", payload: { kind: "upload-update", relPath: n.relPath, sizeBytes: n.sizeBytes, baseRemoteId: n.record.remoteId } }], now());
            });
          } else {
            // Only a hash that MATCHED proves "unchanged". An entry the pool
            // never reached (pause, stop, a request that failed) proves
            // nothing and goes back to the queue.
            this.index.failOp(n.opId, now(), false);
          }
        }
      });
      if (failure) throw failure.err;
    }

    // Backfill: give an older file the content hash it never got, so it can
    // take part in dedup and rename detection. Pure bookkeeping - it reads
    // the file and writes one column, and never touches the network.
    for (const e of entries.filter((x) => (x.op as { kind: string }).kind === "hash-backfill")) {
      const op = e.op as unknown as { remoteId: string; relPath: string };
      const record = this.index.getFileById(pair.id, op.remoteId);
      if (!record) { this.index.completeOp(e.queued.id, now()); continue; }
      // Deferred by the budget: the row is retired unread. The file still
      // has no hash, so the next backfill slice (queued again once the
      // budget clears) picks it up; requeueing it here would spin the drain.
      if (this.budget.deferBackgroundWork) { this.index.completeOp(e.queued.id, now()); continue; }
      // The record says what was synced, so it takes the hash of exactly that
      // file, the same before and after the read. With the hash of an edit
      // still to be sent, the next content check would call the edit synced.
      const abs = longPath(absOf(op.relPath));
      const describes = (st: { size: number; mtimeMs: number } | null, r: SyncFileRecord | undefined): boolean =>
        !!st && !!r && !isAdoptedRecord(r) && st.size === r.localSizeBytes && st.mtimeMs === r.localMtimeMs;
      const pre = await stat(abs).catch(() => null);
      const hash = describes(pre, record) ? await hashFile(abs).catch(() => undefined) : undefined;
      const post = hash ? await stat(abs).catch(() => null) : null;
      this.index.completeOp(e.queued.id, now(), () => {
        // No hash (deleted, unreadable, edited) still completes: retrying
        // forever would burn I/O on a file that cannot be read. The record is
        // read again: a long read leaves time for a newer one.
        const current = hash ? this.index.getFileById(pair.id, op.remoteId) : undefined;
        if (describes(post, record) && describes(post, current)) this.index.upsertFile(pair.id, { ...current!, contentHash: hash });
      });
    }

    // Moves: the bytes are already on the server, so this is metadata only.
    // A renamed 2 GB file costs two small requests instead of 2 GB.
    for (const e of entries.filter((x) => x.op.kind === "move-remote")) {
      const op = e.op as Extract<PlanOp, { kind: "move-remote" }>;
      const record = this.index.getFileById(pair.id, op.remoteId);
      if (!record) { this.index.completeOp(e.queued.id, now()); continue; }
      // The planner re-derives this move from the same rename evidence every
      // scan; once the server has refused it, asking again is pointless.
      if (this.index.getError(pair.id, op.toRelPath)?.permanent) { this.index.failOp(e.queued.id, now(), true); continue; }
      try {
        const newName = op.toRelPath.split("/").pop()!;
        // Same rule as the upload path: a move whose destination folder is
        // not on the server yet is deferred, never redirected to the root.
        const target = resolveParentFolderId(op.toRelPath, {
          rootFolderId: pair.remoteFolderId,
          folderIdFor: (p) => this.remoteFolderIdAt(rt, p),
        });
        if (!target.known) {
          this.waitForFolder(rt, op.toRelPath, target.parentRelPath);
          this.log(pair.id, `Waiting to move "${op.fromRelPath}" - the folder "${target.parentRelPath}" is not on the server yet`);
          this.index.completeOp(e.queued.id, now()); // the next scan finds the move again
          continue;
        }
        const targetFolderId = target.folderId;
        if (targetFolderId !== record.remoteFolderId) {
          await this.client.moveFile(op.remoteId, targetFolderId);
        }
        if (newName !== record.remoteName) {
          await this.client.renameFile(op.remoteId, newName);
        }
        // The local side stays as it was recorded: a rename leaves the date
        // alone, so any other date is an edit the next scan has to look at.
        // The change time it does move (putFile's rule, bypassed here by the
        // op's own commit): unknown, or the next scan would read the file.
        this.index.completeOp(e.queued.id, now(), () => {
          this.index.upsertFile(pair.id, {
            ...record,
            remoteName: newName,
            remoteFolderId: targetFolderId,
            localPath: op.toRelPath,
            localCtimeMs: undefined,
            syncedAt: Date.now(),
          });
        });
        this.dropError(rt, op.toRelPath);
        this.log(pair.id, `Moved "${op.fromRelPath}" to "${op.toRelPath}" on the server - no re-upload`);
      } catch (err: any) {
        if (err?.message === "SESSION_EXPIRED" || isRateLimitError(err)) throw err;
        await this.stopIfUnreachable(rt, err);
        if (isPermissionRefusal(err)) {
          // Refused, not failed. The fallback below (the file reads as new and
          // is re-uploaded) would put a second copy on the server, one the
          // caller may not be allowed to delete either. Ledger both paths: the
          // new one so the uploaders skip it, the old one so delete-remote
          // leaves the server copy where it is. The op is kept as failed,
          // visible, and not requeued.
          this.recordRemoteRefusal(rt, op.toRelPath, "Move", err);
          this.recordRemoteRefusal(rt, op.fromRelPath, "Move", err);
          this.index.failOp(e.queued.id, now(), true);
          continue;
        }
        // Left to the next scan: the base row still points at the old path, so
        // it finds the same move again. Back in the queue, the op would be
        // the next one taken, and asked for without a pause until it worked.
        console.error(`[sync] Server-side move failed for ${op.toRelPath}:`, err?.message ?? err);
        const existing = this.index.getError(pair.id, op.toRelPath);
        this.putError(rt, {
          filePath: op.toRelPath,
          error: err?.message ?? String(err),
          retryCount: (existing?.retryCount ?? 0) + 1,
          lastAttemptAt: now(),
          permanent: false,
          kind: "upload",
        });
        this.index.completeOp(e.queued.id, now());
      }
    }

    const uploadEntries = entries.filter((e) => e.op.kind === "upload-new" || e.op.kind === "upload-update");
    const uploads = uploadEntries.map((e) => {
      const op = e.op as Extract<PlanOp, { kind: "upload-new" | "upload-update" }>;
      return { absPath: absOf(op.relPath), relPath: op.relPath, isNew: op.kind === "upload-new", sizeBytes: op.sizeBytes };
    });
    // An interrupted run leaves its whole batch in the queue, also the files
    // it had sent and recorded before it was interrupted.
    const sent = await Promise.all(uploads.map((u) => this.isRecordedAsIs(rt, u.absPath, u.relPath)));
    const toUpload: UploadEntry[] = [...promoted, ...uploads.filter((_, i) => !sent[i])];

    if (toUpload.length > 0) {
      toUpload.sort((a, b) => a.sizeBytes - b.sizeBytes);
      const smallFiles = toUpload.filter((f) => f.sizeBytes <= RemoteClient.BATCH_FILE_MAX);
      const largeFiles = toUpload.filter((f) => f.sizeBytes > RemoteClient.BATCH_FILE_MAX);
      rt.phase = "transferring";
      rt.statusText = `Uploading ${this.index.countOpsByState(pair.id, "pending").toLocaleString()} files...`;
      this.emitStatus();
      await this.uploadSmallFiles(rt, smallFiles, largeFiles);
      await this.uploadLargeFiles(rt, largeFiles);
    }

    // The uploaders record each file through putFile as it lands, so the ops
    // are completed once their batch has been through the transfer paths. A
    // file that failed carries its own fileErrors row and is retried by the
    // next scan's plan.
    this.index.transaction(() => {
      for (const e of uploadEntries) this.index.completeOp(e.queued.id, now());
      for (const e of entries) {
        const kind = (e.op as { kind: string }).kind;
        if (kind !== "create-remote-folder" && kind !== "check-content" && kind !== "upload-new" && kind !== "upload-update" && kind !== "move-remote" && kind !== "hash-backfill") {
          // Kinds the push path does not execute (deletes are filtered out for
          // push-safe, and two-way still runs through executeActions).
          this.index.completeOp(e.queued.id, now());
        }
      }
    });
  }

  /**
   * Progress comes from the ops table rather than in-memory counters, so the
   * numbers survive a restart mid-sync and describe what is actually left
   * rather than what this process happens to remember.
   */
  private refreshQueueProgress(rt: PairRuntime): void {
    const pairId = rt.pair.id;
    const since = rt.batchStartedAt || 0;
    const pending = this.index.countOpsByState(pairId, "pending");
    const running = this.index.countOpsByState(pairId, "running");
    const done = this.index.countOpsByState(pairId, "done", since);
    rt.completedFilesInBatch = done;
    rt.totalFilesInBatch = pending + running + done;
  }

  /**
   * Retention sweep for completed ops, at most once per OPS_SWEEP_EVERY_MS.
   * It used to run only at engine start, so a machine that stays up for
   * weeks kept every done row of every scan, and the progress counts above
   * (done rows since the run began) had ever more history to step over.
   */
  private lastOpsSweepAt = 0;
  private maybeSweepDoneOps(now = Date.now()): void {
    if (now - this.lastOpsSweepAt < OPS_SWEEP_EVERY_MS) return;
    this.lastOpsSweepAt = now;
    try {
      this.index.sweepDoneOps(now - OPS_RETENTION_MS);
    } catch (err) {
      this.logSwallowed("ops sweep", err);
    }
  }

  /**
   * Queue a bounded slice of hash-backfill work, but only when the pair has
   * nothing else to do. It is strictly an optimization for later syncs, so it
   * must never compete with real transfers - and the batch is capped so the
   * queue depth stays predictable. Successive scans work through the rest.
   */
  private enqueueHashBackfill(rt: PairRuntime): void {
    const pairId = rt.pair.id;
    // Optional work: under memory pressure it waits for the budget to clear
    // (resumeBackgroundWork queues it then).
    if (this.budget.deferBackgroundWork) return;
    try {
      if (this.index.countOpsByState(pairId, "pending") > 0) return;
      const remaining = this.index.countFilesWithoutHash(pairId);
      if (remaining === 0) return;
      const batch = this.index.findFilesWithoutHash(pairId, HASH_BACKFILL_BATCH);
      this.index.enqueueOps(
        pairId,
        batch.map((r) => ({ kind: "hash-backfill", payload: { kind: "hash-backfill", remoteId: r.remoteId, relPath: r.localPath } })),
        Date.now(),
      );
      this.log(pairId, `Indexing ${batch.length.toLocaleString()} older file(s) for faster future syncs (${remaining.toLocaleString()} left)`);
    } catch (err: any) {
      console.error("[sync] Could not queue hash backfill:", err?.message ?? err);
    }
  }

  /**
   * One push-scan window's decision: confirm the pre-populated rows whose
   * date agrees, plan with the planner (the engine's one decision point), and
   * persist the ops.
   * `confirmedMissing` is what rename detection proved gone (empty for an
   * ordinary window, whose rename candidates are held for the walk's end).
   */
  private async planAndEnqueueScanWindow(
    rt: PairRuntime,
    files: Map<string, LocalFile>,
    folders: Set<string>,
    confirmedMissing: Set<string>,
    totals: { new: number; modified: number; verify: number; folders: number },
    /** Every base row at the window's keys, already read (see drainWindow). */
    rowsAt?: Map<string, SyncFileRecord[]>,
  ): Promise<void> {
    const { pair } = rt;
    const at = (relPath: string): SyncFileRecord | undefined =>
      rowsAt ? rowsAt.get(indexPathKey(relPath))?.[0] : this.index.getFileByPath(pair.id, relPath);
    // State repair, not a decision: a record pre-populated from a remote
    // snapshot (reinstall) is adopted (isAdoptedRecord), and says nothing
    // about the file here yet. An unchanged tree is confirmed by size and date
    // alone, so it is neither sent nor read again. What the date does not
    // confirm stays adopted, and the planner has its content checked. A real
    // 1970 file (mtime 0, onDisk) is not adopted, so it is never "repaired"
    // here and its edits go through the ordinary mtime and hash path. One
    // transaction for the window: a row written by itself is an fsync.
    this.index.transaction(() => {
      for (const [relPath, file] of files) {
        const record = at(relPath);
        if (record && isAdoptedRecord(record) && isAsListed(record, file)) {
          const repaired: SyncFileRecord = { ...record, localMtimeMs: file.mtimeMs, localCtimeMs: file.ctimeMs, onDisk: true };
          this.putFile(rt, repaired);
          const list = rowsAt?.get(indexPathKey(relPath));
          if (list) list[list.indexOf(record)] = repaired; // the planner reads the repaired row
        }
      }
    });

    // ONE decision point for the whole engine. localScanIncomplete is true by
    // construction here: a window is a slice of the tree, so "absent locally"
    // cannot be concluded from it - without this the planner would read every
    // file outside the current window as deleted.
    //
    // Consequence, kept deliberately: in push mode a full scan never applies
    // a deletion made while the app was closed (only the live watcher's
    // unlink events delete on the server). Concluding "gone" needs the whole
    // tree walked without a single unreadable folder, and acting on it from a
    // windowed walk is how an unmounted drive or a permission flip would
    // empty the cloud copy. Offline deletions stay on the server until the
    // user removes them there or a watcher event reports them.
    const ops = filterOpsForMode(
      plan({
        local: { files, folders },
        remote: null,
        base: rowsAt ? this.baseViewWithRows(rt, rowsAt) : this.baseViewFor(rt),
        conflictStrategy: pair.conflictStrategy || "keep-both",
        localScanIncomplete: true,
        confirmedMissing,
      }),
      pair.syncMode || "push-safe",
    );

    // The window's decisions are PERSISTED rather than executed inline. A
    // crash now resumes from these rows instead of re-walking the tree to
    // reach the same conclusions - three hours of decided work used to die
    // with the process (2026-08-20 stress test).
    if (ops.length > 0) {
      for (const op of ops) {
        if (op.kind === "create-remote-folder") totals.folders++;
        else if (op.kind === "check-content") totals.verify++;
        else if (op.kind === "upload-new") totals.new++;
        else if (op.kind === "upload-update") totals.modified++;
        if (op.kind === "upload-new" || op.kind === "upload-update") {
          rt.totalBytesInBatch += op.sizeBytes;
        }
      }
      // Absolute paths are resolvable from the pair root, so the queued op
      // stays a plain PlanOp and survives a restart with no side table.
      this.index.enqueueOps(pair.id, ops.map((op) => ({ kind: op.kind, payload: op })), Date.now());
      if (!rt.batchStartedAt) rt.batchStartedAt = Date.now();
      this.backpressure(rt).add(ops.length);
    }
  }

  /**
   * The rows a push scan's held rename candidates may pair with, hashes
   * attached to the candidates. After a COMPLETE walk (`gen` set) the rows
   * the walk did not stamp are matched by (size, hash) through the index and
   * only those are stat'd; after an incomplete one the per-row stat check
   * (markRenameCandidates) runs over the held files instead.
   */
  private async pairHeldRenames(rt: PairRuntime, held: Map<string, LocalFile>, gen: number | null): Promise<Set<string>> {
    if (gen === null) return this.markRenameCandidates(rt, held, new Map());
    const root = rt.pair.localPath;
    const { confirmedMissing } = await pairRenamesAfterWalk(this.index, rt.pair.id, held, gen, {
      // Anything but a clean ENOENT counts as present: unreadable is not gone.
      exists: (relPath) => stat(longPath(join(root, relPath))).then(() => true, (err: NodeJS.ErrnoException) => err?.code !== "ENOENT"),
      hash: (relPath) => hashFile(longPath(join(root, relPath))).catch(() => undefined),
    }, {
      concurrency: this.hashConcurrency(),
      shouldStop: () => this.stopped || (rt.status as SyncPairStatus) === "paused",
    });
    return confirmedMissing;
  }

  /**
   * Attach content hashes to the files in a window that could be renames,
   * and return the base rows proven gone from disk. The selection rules live
   * in rename-candidates.ts; this supplies the I/O. `seen` memoizes "does
   * this old path still exist" for the whole scan, so a tracked file is
   * stat'd at most once however many windows ask about its size.
   */
  private async markRenameCandidates(
    rt: PairRuntime, files: Map<string, LocalFile>, seen: Map<string, boolean>,
    /** How `files` is keyed when not by display path (the two-way scan: pathKey). */
    keyOf?: (relPath: string) => string,
  ): Promise<Set<string>> {
    const root = rt.pair.localPath;
    const { confirmedMissing } = await markRenameCandidatesIn(this.index, rt.pair.id, files, {
      exists: async (relPath) => {
        const memo = seen.get(relPath);
        if (memo !== undefined) return memo;
        // Anything but a clean ENOENT counts as present: unreadable is not gone.
        const present = await stat(longPath(join(root, relPath))).then(() => true, (err: NodeJS.ErrnoException) => err?.code !== "ENOENT");
        seen.set(relPath, present);
        return present;
      },
      hash: (relPath) => hashFile(longPath(join(root, relPath))).catch(() => undefined),
    }, {
      concurrency: this.hashConcurrency(),
      shouldStop: () => this.stopped || (rt.status as SyncPairStatus) === "paused",
      keyOf,
    });
    return confirmedMissing;
  }

  /**
   * Try to upload only the parts of a file the server does not already have.
   *
   * Returns the committed result, or null to mean "use the normal path" -
   * which is the answer for anything at all doubtful. The whole-file upload is
   * the proven path and stays the default; this is an optimization layered on
   * top, and an optimization that fails must cost time, never data.
   */
  private async tryDeltaUpload(
    rt: PairRuntime,
    absPath: string,
    relPath: string,
    sizeBytes: number,
    existingFileId: string | null,
    remoteFolderId: string | null,
    /** Contract 1, threaded through the delta door too (fix round 1, F1). */
    expectedVersion: number | null,
    /** Contract 2: the local mtime in unix seconds, from the caller's stat. */
    sourceModifiedAt: number | null,
    /** The caller's stat mtime: the file the delta must describe. */
    mtimeMs: number,
    // Same shape uploadFile returns, so the caller treats both identically.
  ): Promise<{ fileId: string; name: string; version?: number; updatedAt?: number } | null | typeof DELTA_STOPPED> {
    const pair = rt.pair;
    if (!existingFileId) return null; // a new file has nothing to diff against
    // Chunking is a full extra read plus a chunk list in memory: optional
    // work the budget defers under memory pressure. The whole-file door is
    // always correct, so deferring costs bandwidth, never data.
    if (this.budget.deferBackgroundWork) return null;
    // Decide what can be decided without reading the file first. A file
    // outside the delta size window, or one with no chunk list to diff
    // against, would be chunked only for shouldAttemptDelta to say no.
    if (!blockTrackingApplies(sizeBytes)) return null;
    const prior = this.index.getBlocks(pair.id, existingFileId);
    if (prior.length === 0) return null;
    // The chunk list must describe the bytes the PUTs send and the commit
    // declares. A save between chunking and the commit made the server
    // assemble chunks that do not match the declared hashes. So the file is
    // re-stat-ed after chunking and again after the PUTs, against the stat
    // the caller took; any change abandons the delta for the whole-file door,
    // which reads the file afresh and has its own torn-upload guard.
    const unchanged = async (): Promise<boolean> => {
      const now = await stat(longPath(absPath)).catch(() => null);
      return !!now && now.size === sizeBytes && now.mtimeMs === mtimeMs;
    };
    let chunks;
    try {
      chunks = await chunkFile(absPath);
    } catch {
      return null;
    }
    if (!(await unchanged())) return null;

    const decision = shouldAttemptDelta(sizeBytes, prior.length, chunks.length);
    if (!decision.attempt) return null;

    try {
      const hashes = chunks.map((c) => c.hash);
      const missing = await this.client.chunksMissing(pair.workspaceId, hashes);
      let missingBytes = 0;
      for (const c of chunks) if (missing.has(c.hash)) missingBytes += c.size;

      if (!deltaIsWorthIt(sizeBytes, missingBytes)) return null;

      const toSend = chunks.filter((c) => missing.has(c.hash));
      if (toSend.length > 0) {
        // Deduplicate by hash: a file can repeat a chunk (long runs of zeros),
        // and uploading the same content twice is wasted bandwidth.
        const unique = new Map<string, typeof toSend[number]>();
        for (const c of toSend) if (!unique.has(c.hash)) unique.set(c.hash, c);
        const presigned = await this.client.presignChunks(
          pair.workspaceId, pair.region,
          [...unique.values()].map((c) => ({ hash: c.hash, size: c.size })),
        );
        for (const c of unique.values()) {
          // A pause stops the upload; it is not a reason to send the whole file.
          if (this.stopped || (rt.status as SyncPairStatus) === "paused") return DELTA_STOPPED;
          const target = presigned.get(c.hash);
          if (!target) return null; // server declined this chunk - fall back
          await this.client.uploadChunkToPresignedUrl(target.url, absPath, c.offset, c.size);
        }
      }
      if (this.stopped || (rt.status as SyncPairStatus) === "paused") return DELTA_STOPPED;
      if (!(await unchanged())) {
        this.log(pair.id, `"${relPath}" changed while its changed parts were being sent - sending the whole file instead`);
        return null;
      }

      const name = relPath.split("/").pop()!;
      const ext = name.includes(".") ? name.split(".").pop()! : null;
      const committed = await this.client.commitChunks({
        workspaceId: pair.workspaceId,
        region: pair.region,
        fileId: existingFileId,
        folderId: remoteFolderId,
        name,
        size: sizeBytes,
        contentType: "application/octet-stream",
        ext,
        chunks: chunks.map((c) => ({ hash: c.hash, size: c.size })),
        expectedVersion,
        sourceModifiedAt,
      });

      // The chunk list we just proved is what the next delta diffs against.
      this.index.setBlocks(pair.id, committed.fileId, chunks.map((c, idx) => ({
        idx, offset: c.offset, size: c.size, hash: c.hash,
      })));

      const savedMb = Math.round((sizeBytes - missingBytes) / 1024 / 1024);
      this.log(pair.id, `Sent only the changed parts of "${relPath}" - ${savedMb} MB reused from the server`);
      // updatedAt is left out on purpose: the commit response does not carry
      // one, and the caller's estimate is better than a guess here.
      return { fileId: committed.fileId, name, version: committed.version };
    } catch (err: any) {
      if (err?.message === "SESSION_EXPIRED") throw err;
      // A version conflict is an ANSWER, not a failure: falling back to the
      // whole-file upload would re-ask the same question and 409 again.
      if (isVersionConflict(err)) throw err;
      // Any other failure: say so once and let the normal upload handle it.
      console.error(`[sync] Delta upload failed for ${relPath}, sending whole file:`, err?.message ?? err);
      return null;
    }
  }

  /**
   * Chunk a file and store its block list. Content-defined chunking means an
   * insert or delete in the middle only changes the chunks around the edit,
   * so the next upload can skip everything the server already holds.
   *
   * Never throws: a missing chunk list only costs a future optimization.
   * Very large files are chunked with a larger average size so the block
   * count stays sane (a 10 GB file at 1 MB chunks would be 10,000 rows).
   */
  private async recordBlocks(
    rt: PairRuntime, remoteId: string, absPath: string, sizeBytes: number,
    /** The stat the upload recorded. A file edited since is not chunked: its
     *  blocks would describe bytes the server never received. */
    expect?: { size: number; mtimeMs: number },
  ): Promise<void> {
    if (!blockTrackingApplies(sizeBytes)) return;
    try {
      if (expect) {
        const now = await stat(longPath(absPath)).catch(() => null);
        if (!now || now.size !== expect.size || now.mtimeMs !== expect.mtimeMs) return;
      }
      const chunks = await chunkFile(absPath);
      this.index.setBlocks(rt.pair.id, remoteId, chunks.map((c, idx) => ({
        idx, offset: c.offset, size: c.size, hash: c.hash,
      })));
    } catch {
      // Chunking is best-effort - the file is already synced either way.
    }
  }

  // ── Optional background work (resource budget) ───────────────────
  //
  // Block lists and hash backfill only make LATER syncs cheaper. They read
  // whole files, so they wait behind real transfers (a permit from the
  // transfer semaphore each) and pause entirely while the budget says
  // deferBackgroundWork, resuming when it clears (setResourceBudget).

  /** Block-list recordings waiting their turn, newest per file. */
  private blockQueue = new Map<string, { rt: PairRuntime; remoteId: string; absPath: string; sizeBytes: number; expect: { size: number; mtimeMs: number } }>();
  private blockQueueRunning = false;

  private scheduleRecordBlocks(rt: PairRuntime, remoteId: string, absPath: string, expect: { size: number; mtimeMs: number }): void {
    if (!blockTrackingApplies(expect.size)) return;
    const key = `${rt.pair.id}\0${remoteId}`;
    this.blockQueue.delete(key); // re-insert so a newer upload goes to the back
    this.blockQueue.set(key, { rt, remoteId, absPath, sizeBytes: expect.size, expect });
    void this.runBlockQueue();
  }

  private async runBlockQueue(): Promise<void> {
    if (this.blockQueueRunning) return;
    this.blockQueueRunning = true;
    try {
      while (this.blockQueue.size > 0) {
        if (this.stopped) { this.blockQueue.clear(); return; }
        // Parked, not dropped: resumeBackgroundWork restarts this loop.
        if (this.budget.deferBackgroundWork) return;
        const [key, job] = this.blockQueue.entries().next().value!;
        this.blockQueue.delete(key);
        if (this.runtimes.get(job.rt.pair.id) !== job.rt) continue; // pair stopped or replaced
        await this.transferSemaphore.acquire();
        try {
          await this.recordBlocks(job.rt, job.remoteId, job.absPath, job.sizeBytes, job.expect);
        } finally {
          this.transferSemaphore.release();
        }
      }
    } finally {
      this.blockQueueRunning = false;
    }
  }

  /** The budget stopped deferring: restart what it parked. */
  private resumeBackgroundWork(): void {
    void this.runBlockQueue();
    for (const rt of this.runtimes.values()) {
      const mode = rt.pair.syncMode || "push-safe";
      if (mode !== "push" && mode !== "push-safe") continue; // backfill is a push-scan step
      if (this.stopped || rt.syncing || rt.status !== "idle") continue;
      void this.runBackfillPass(rt);
    }
  }

  /** One bounded slice of hash backfill outside a scan (see resumeBackgroundWork). */
  private async runBackfillPass(rt: PairRuntime): Promise<void> {
    rt.syncing = true;
    try {
      this.enqueueHashBackfill(rt);
      await this.drainOps(rt, () => true);
    } catch (err) {
      this.logSwallowed("hash backfill", err);
    } finally {
      this.endRun(rt);
      this.replayQueued(rt);
    }
  }

  private async statOrNull(absPath: string): Promise<{ size: number; mtimeMs: number; ctimeMs: number } | null> {
    return stat(longPath(absPath)).catch(() => null);
  }

  /**
   * Read the files whose size does not tell whether they changed: the mtime is
   * another one, or the record only says what the server has. One that still
   * holds what its record stands for comes back in `unchanged` with the record
   * to write (null when it is gone again, and there is nothing to do). Any
   * other goes to `toUpload`, also one that cannot be read. A request that
   * fails ends the round with what was settled before it: no answer must
   * never read as "another file".
   */
  private async hashCandidates(
    rt: PairRuntime, needsHash: NeedsHashEntry[], toUpload: UploadEntry[],
  ): Promise<{ unchanged: Map<string, SyncFileRecord | null>; failure?: { err: unknown } }> {
    const unchanged = new Map<string, SyncFileRecord | null>();
    if (needsHash.length === 0) return { unchanged };
    const { pair } = rt;
    this.log(pair.id, `Verifying ${needsHash.length.toLocaleString()} files (same size, checking content)...`);
    rt.statusText = `Checking ${needsHash.length} changed files...`;
    this.emitStatus();
    let actuallyChanged = 0;
    const failure = await runPool(needsHash, () => this.hashConcurrency(), async (entry) => {
      const record = await this.confirmedRecord(entry);
      if (record || (await this.provenAbsent(rt, entry.relPath))) {
        unchanged.set(entry.relPath, record);
      } else {
        toUpload.push({ absPath: entry.absPath, relPath: entry.relPath, isNew: false, sizeBytes: entry.sizeBytes });
        actuallyChanged++;
      }
      this.markProgress(rt);
    }, () => this.stopped || (rt.status as SyncPairStatus) === "paused").then(() => undefined, (err: unknown) => ({ err }));
    this.log(pair.id, `Verification done: ${actuallyChanged} actually changed, ${unchanged.size} unchanged (content identical)`);
    return { unchanged, failure };
  }

  /**
   * The record of a file that still holds what `record` stands for, with the
   * mtime it was read at. Null for another content, and when there is no
   * telling. A record without a hash of its own (read from the server's list,
   * or older than the hashes) is held against the server's version.
   */
  private async confirmedRecord({ absPath, record }: NeedsHashEntry): Promise<SyncFileRecord | null> {
    if (record.contentHash) {
      const pre = await this.statOrNull(absPath);
      if (!pre || (await hashFile(longPath(absPath)).catch(() => null)) !== record.contentHash) return null;
      // Saved while it was read: that is an edit, whatever the hash says.
      const post = await this.statOrNull(absPath);
      if (post?.size !== pre.size || post.mtimeMs !== pre.mtimeMs) return null;
      return { ...record, localMtimeMs: pre.mtimeMs, localCtimeMs: pre.ctimeMs, onDisk: true };
    }
    const server: ServerVersion | null = record.listed?.sha256
      ? { id: record.remoteId, sizeBytes: record.remoteSizeBytes, contentHash: record.listed.sha256, version: record.remoteVersion, updatedAt: record.remoteUpdatedAt }
      : await this.client.getFileIntegrity(record.remoteId);
    const found = server ? await this.compareContent(absPath, server) : null;
    if (!server || !found?.same) return null;
    return syncedRecord(record.localPath, {
      id: record.remoteId, name: record.remoteName, folder_id: record.remoteFolderId,
      updated_at: record.remoteUpdatedAt, current_version: record.remoteVersion,
    }, server, found);
  }

  /**
   * Create newly discovered folders on the server via the batch API, one
   * depth level at a time. The server assigns IDs only when a batch returns,
   * so a folder can never share a request with its own parent - the parent's
   * ID wouldn't exist yet to send. Grouping by depth guarantees every parent
   * was created (and its ID recorded in state.folders) by an earlier level's
   * request. Chunking the whole depth-sorted list instead flattens the tree:
   * any folder whose parent sat in the same chunk of 500 silently fell back
   * to the pair root.
   */
  private async createNewFolders(rt: PairRuntime, newFolders: string[]): Promise<void> {
    if (newFolders.length === 0) return;
    const { pair, state } = rt;
    newFolders.sort((a, b) => a.split("/").length - b.split("/").length);
    const FOLDER_BATCH_SIZE = 500;

    rt.statusText = `Creating ${newFolders.length.toLocaleString()} folders on server...`;
    this.log(pair.id, `Creating ${newFolders.length.toLocaleString()} folders on server...`);
    this.emitStatus();

    let foldersCreated = 0;
    const over = (): boolean => this.stopped || (rt.status as SyncPairStatus) === "paused";
    const createOne = async (relPath: string): Promise<void> => {
      if (!over() && (await this.makeRemoteFolder(rt, relPath))) foldersCreated++;
    };
    // Folders whose parent has no recorded ID even in level order. Created
    // individually below - never batched with a guessed parent, which is what
    // flattened trees.
    const deferred: string[] = [];
    let levelStart = 0;
    while (levelStart < newFolders.length) {
      const depth = newFolders[levelStart].split("/").length;
      let levelEnd = levelStart;
      while (levelEnd < newFolders.length && newFolders[levelEnd].split("/").length === depth) levelEnd++;

      for (let i = levelStart; i < levelEnd; i += FOLDER_BATCH_SIZE) {
        if (this.stopped || (rt.status as SyncPairStatus) === "paused") return;

        const chunk = newFolders.slice(i, Math.min(i + FOLDER_BATCH_SIZE, levelEnd));

        // Build the batch request: resolve parent IDs from already-created folders
        const batchEntries: { name: string; parent_id: string | null }[] = [];
        const batchRelPaths: string[] = [];
        for (const relPath of chunk) {
          const parts = relPath.split("/");
          const folderName = parts[parts.length - 1];
          const parentRelPath = parts.slice(0, -1).join("/");
          if (parentRelPath && !this.index.getFolder(rt.pair.id, parentRelPath)) {
            deferred.push(relPath);
            continue;
          }
          batchEntries.push({
            name: folderName,
            parent_id: parentRelPath ? this.index.getFolder(rt.pair.id, parentRelPath)!.remoteId : pair.remoteFolderId,
          });
          batchRelPaths.push(relPath);
        }
        if (batchEntries.length === 0) continue;

        const unanswered: string[] = [];
        try {
          const resultMap = await this.client.createFoldersBatch(pair.workspaceId, batchEntries);

          // Update local state with created folder IDs
          for (let j = 0; j < batchEntries.length; j++) {
            const relPath = batchRelPaths[j];
            const entry = batchEntries[j];
            const key = `${entry.parent_id ?? "null"}:${entry.name}`;
            const folderId = resultMap.get(key);
            if (!folderId) {
              // Left out without a word: asked for by itself, the server says why.
              unanswered.push(relPath);
              continue;
            }
            foldersCreated++;
            this.putFolder(rt, {
              remoteId: folderId,
              remoteName: entry.name,
              remoteParentId: entry.parent_id,
              localPath: relPath,
              syncedAt: Date.now(),
            });
            this.dropError(rt, relPath);
          }
          rt.statusText = `Creating folders... ${foldersCreated.toLocaleString()} of ${newFolders.length.toLocaleString()}`;
          this.emitStatus();
        } catch (err: any) {
          if (endsTheRun(err)) throw err;
          // Batch failed - fall back to individual creation for this chunk
          console.error("[sync] Batch folder creation failed, falling back to individual:", err.message);
          unanswered.push(...batchRelPaths);
        }
        await runPool(unanswered, () => this.transferLimit(), createOne, over);
      }
      levelStart = levelEnd;
    }
    for (const relPath of deferred) await createOne(relPath);
    if (foldersCreated > 0) {
      this.log(pair.id, `Created ${foldersCreated.toLocaleString()} folders on server`);
    }
  }

  /**
   * Presigned URL upload for small files: Client → Worker (get presigned
   * URLs) → Client → R2 directly (bounded) → Client → Worker (commit DB
   * records). Worker never touches file bytes. Files the manifest path can't
   * handle are pushed onto `largeFiles` for the streaming path.
   */
  private async uploadSmallFiles(
    rt: PairRuntime,
    smallFiles: UploadEntry[],
    largeFiles: UploadEntry[],
  ): Promise<void> {
    const pinTokens: PinToken[] = [];
    try {
      await this.uploadSmallFilesPinned(rt, smallFiles, largeFiles, pinTokens);
    } finally {
      for (const t of pinTokens) unpinSource(t);
    }
  }

  private async uploadSmallFilesPinned(
    rt: PairRuntime,
    smallFiles: UploadEntry[],
    largeFiles: UploadEntry[],
    pinTokens: PinToken[],
  ): Promise<void> {
    const { pair, state } = rt;
    const MANIFEST_BATCH = 5000; // files per manifest request (Worker CPU limit)
    const COMMIT_BATCH = 5000; // files per commit request

    // Build + process manifest chunks LAZILY from smallFiles: each request
    // only materializes a ≤MANIFEST_BATCH window.
    let smallIdx = 0;
    let batchNo = 0;
    while (smallIdx < smallFiles.length) {
      if (this.stopped || (rt.status as SyncPairStatus) === "paused") return;

      const mChunk: { relPath: string; name: string; size: number; folder_id: string | null; absPath: string }[] = [];
      while (smallIdx < smallFiles.length && mChunk.length < MANIFEST_BATCH) {
        const f = smallFiles[smallIdx++];
        if (this.uploadGivenUp(rt, f.relPath)) continue;
        // An UPDATE never takes the manifest: the manifest is a door for new
        // files and skips any folder:name:size the server already holds, so
        // a same-size edit sent this way was counted as done while the cloud
        // kept the old bytes for good. A file with a base record (or a known
        // server id) goes to the update door instead, which sends
        // existingFileId and the version guard, as large files always have.
        if (f.existingFileId || this.index.getFileByPath(rt.pair.id, f.relPath)) {
          largeFiles.push(f);
          continue;
        }
        // Replaced by a symlink since the scan, or a folder above it swapped
        // for one: never followed. Pinned before the manifest request waits
        // on the network, so every later read must find this same file
        // (source-pin.ts, bounty report 2026-12-18; this door used to check
        // only the last path component).
        const pinToken = await pinUploadSource(pair.localPath, f.relPath, f.absPath);
        pinTokens.push(pinToken);
        if (!pinToken.pin.identity) {
          this.log(pair.id, `Skipped "${f.relPath}" - ${pinToken.pin.why}`);
          continue;
        }
        const parentRelPath = f.relPath.split("/").slice(0, -1).join("/");
        // A parent with no recorded remote id means folder creation failed or
        // was skipped for it. This used to fall back to the PAIR ROOT, which
        // filed the whole tree's same-named files (every locale dir's
        // XLC_LOCALE...) into one folder - the duplicate factory behind the
        // commit FK bomb, and a silently wrong tree even when it worked.
        // Defer the file instead: the error ladder retries it after the next
        // scan's folder phase, and gives up visibly if the parent never comes.
        const parentFolderId = parentRelPath ? this.remoteFolderIdAt(rt, parentRelPath) : undefined;
        if (parentRelPath && parentFolderId === undefined) {
          this.waitForFolder(rt, f.relPath, parentRelPath);
          continue;
        }
        const folderId = parentRelPath ? parentFolderId! : pair.remoteFolderId;
        mChunk.push({ relPath: f.relPath, name: basename(f.absPath), size: f.sizeBytes, folder_id: folderId, absPath: f.absPath });
      }
      if (mChunk.length === 0) continue;
      batchNo++;

      rt.statusText = `Preparing upload batch ${batchNo}...`;
      this.emitStatus();

      let manifest: Awaited<ReturnType<typeof this.client.requestManifest>>;
      try {
        manifest = await this.client.requestManifest(
          pair.workspaceId,
          pair.remoteFolderId,
          pair.region,
          mChunk.map(f => ({ relPath: f.relPath, name: f.name, size: f.size, folder_id: f.folder_id })),
        );
      } catch (err: any) {
        if (err.message === "SESSION_EXPIRED") throw err;
        if (isRateLimitError(err)) throw err;
        await this.stopIfUnreachable(rt, err);
        // Manifest failed - fall back to old batch upload for this chunk
        console.error("[sync] Presigned manifest failed, falling back to batch:", err.message);
        // Mark these files for individual upload by pushing to largeFiles
        for (const f of mChunk) largeFiles.push({ absPath: f.absPath, relPath: f.relPath, isNew: true, sizeBytes: f.size });
        continue;
      }

      // What the server did not hand a URL for: refused outright, or skipped
      // because it already holds that folder:name:size. A skip is NOT proof
      // the bytes are ours (every file here has no base record, see above),
      // so it is verified before anything counts it as synced.
      const signed = new Set(manifest.uploads.map((u) => u.relPath));
      const refusedByPath = new Map((manifest.refused ?? []).map((r) => [r.relPath, r.error] as const));
      for (const [relPath, error] of refusedByPath) {
        const existing = this.index.getError(rt.pair.id, relPath);
        this.putError(rt, { filePath: relPath, error, retryCount: (existing?.retryCount ?? 0) + 1, lastAttemptAt: Date.now(), permanent: false, kind: "upload" });
        this.log(pair.id, `Server refused "${relPath}" - ${error}`);
      }
      const skipped = mChunk.filter((f) => !signed.has(f.relPath) && !refusedByPath.has(f.relPath));
      if (skipped.length > 0) await this.verifyManifestSkips(rt, skipped, largeFiles);
      this.emitStatus();

      if (manifest.uploads.length === 0) continue;

      // Upload directly to R2 via presigned URLs - bounded worker pool
      const uploaded: typeof manifest.uploads = [];
      let uploadFatalErr: Error | null = null;

      // Built once and reused by the upload workers and the commit loop below.
      // Both used to `mChunk.find()` per file, so a 5,000-file batch did ~25M
      // string comparisons twice over.
      const mChunkByPath = new Map(mChunk.map(f => [f.relPath, f]));

      // One stat per file BEFORE its PUT. This is what the record will carry
      // (not a stat taken after the PUT, which would describe a save that was
      // never sent), and what the transport checks the file against after.
      const preStats = new Map<string, import("fs").Stats>();
      const md5ByPath = new Map<string, string>();
      const uploadOne = async (upload: (typeof manifest.uploads)[number]): Promise<void> => {
        const entry = mChunkByPath.get(upload.relPath);
        if (!entry) return;

        try {
          const pre = await sourceStat(entry.absPath);
          preStats.set(upload.relPath, pre);
          const put = await this.client.uploadToPresignedUrl(
            upload.url,
            entry.absPath,
            upload.size,
            upload.contentType,
            { expect: { size: pre.size, mtimeMs: pre.mtimeMs } },
          );
          md5ByPath.set(upload.relPath, put.md5);
          uploaded.push(upload);

          // Update progress
          rt.completedFilesInBatch++;
          rt.completedBytesInBatch += upload.size;
          this.markProgress(rt);
          this.emitStatus();
        } catch (err: any) {
          // Same fatal classes the download loop recognises. Without this the
          // workers drained the queue recording one per-file error after
          // another against a session that was already gone, and the caller
          // was never told to stop and re-auth.
          if (err.message === "SESSION_EXPIRED") { uploadFatalErr = err; return; }
          if (isRateLimitError(err)) { uploadFatalErr = err; return; }
          await this.stopIfUnreachable(rt, err);
          console.error(`[sync] Presigned upload failed for ${upload.relPath}:`, err.message);
          const existing = this.index.getError(rt.pair.id, upload.relPath);
          this.putError(rt, {
            filePath: upload.relPath,
            error: err.message,
            retryCount: (existing?.retryCount ?? 0) + 1,
            lastAttemptAt: Date.now(),
            permanent: false,
            kind: "upload",
          });
        }
      };

      // Sized per chunk: uploads are globally sorted by size, so each chunk is
      // size-homogeneous and a chunk of tiny files runs a deeper pipeline than
      // one of near-5MB files.
      const chunkMaxBytes = manifest.uploads.reduce((m, u) => Math.max(m, u.size), 0);
      await runPool(
        manifest.uploads,
        () => directConcurrencyFor(this.transferLimit(), chunkMaxBytes, this.budget.transferCeiling),
        uploadOne,
        () => this.stopped || (rt.status as SyncPairStatus) === "paused" || uploadFatalErr !== null,
      );
      if (uploadFatalErr) throw uploadFatalErr;

      // Commit uploaded files to DB in batches
      if (uploaded.length > 0) {
        for (let cStart = 0; cStart < uploaded.length; cStart += COMMIT_BATCH) {
          if (this.stopped || (rt.status as SyncPairStatus) === "paused") return;

          const cChunk = uploaded.slice(cStart, cStart + COMMIT_BATCH);
          // The stat taken BEFORE each file's PUT (see preStats). It rides
          // along as source_modified_at (Contract 2) and is the state the
          // record below stores, so an edit saved during the PUT still looks
          // changed to the next scan.
          const statsByPath = new Map<string, import("fs").Stats | null>();
          for (const u of cChunk) {
            statsByPath.set(u.relPath, preStats.get(u.relPath) ?? null);
          }
          // A guard only makes sense when the manifest handed back the id we
          // already track for that path - a fresh id is a create, and
          // guarding it against our old file's version would be nonsense.
          const guards = shouldSendVersionGuard({ conflictStrategy: pair.conflictStrategy, reason: "sync" });
          const guardForCommit = (u: { relPath: string; fileId: string }): number | null => {
            const base = this.index.getFileByPath(pair.id, u.relPath);
            return expectedVersionFor({
              baseVersion: base?.remoteVersion,
              isUpdate: base?.remoteId === u.fileId,
              sendGuard: guards,
            });
          };
          const movedOn: SyncConflict[] = [];
          try {
            const commitRes = await this.client.commitUploads(
              pair.workspaceId,
              pair.region,
              cChunk.map(u => {
                const st = statsByPath.get(u.relPath);
                return {
                  file_id: u.fileId,
                  r2_key: u.r2Key,
                  name: u.name,
                  size: u.size,
                  folder_id: u.folderId,
                  content_type: u.contentType,
                  ext: u.ext,
                  source_modified_at: st ? sourceMtimeSeconds(st.mtimeMs) : null,
                  expected_version: guardForCommit(u),
                };
              }),
            );

            // A file the server refused as version_conflict is a decision for
            // the planner, exactly as on the init path - not a failed upload.
            // Collected here and settled once this chunk is written down: a
            // failure to settle one must not mark the whole chunk as unsaved.
            for (const [fileId, currentVersion] of commitRes.conflicts) {
              const u = cChunk.find((x) => x.fileId === fileId);
              const base = this.index.getFileById(pair.id, fileId);
              if (!u || !base) continue;
              const abs = join(pair.localPath, u.relPath);
              const st = statsByPath.get(u.relPath) ?? null;
              this.log(pair.id, `"${u.relPath}" changed on the server since it was last synced (server version ${currentVersion ?? "?"}, ours ${base.remoteVersion}) - treating as a conflict`);
              movedOn.push({
                id: `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
                pairId: pair.id,
                localPath: abs,
                remoteName: base.remoteName,
                remoteId: fileId,
                localMtimeMs: st?.mtimeMs ?? base.localMtimeMs,
                remoteUpdatedAt: base.remoteUpdatedAt,
                localSizeBytes: st?.size ?? base.localSizeBytes,
                remoteSizeBytes: base.remoteSizeBytes,
                detectedAt: Date.now(),
              });
            }

            // Update local state (prefer server-authoritative version/updated_at)
            // One index transaction per commit chunk: at synchronous=FULL an
            // autocommitted row is an fsync each. Everything inside is sync.
            this.index.transaction(() => {
              for (const u of cChunk) {
                if (commitRes.conflicts.has(u.fileId)) continue; // settled below
                // A refused file did NOT land (oversized, or the name is already
                // taken in that folder) - marking it synced here is how refusals
                // used to become phantoms that never retried and never surfaced.
                const refusal = commitRes.refused.get(u.fileId);
                if (refusal) {
                  this.log(pair.id, `Server refused "${u.relPath}" - ${refusal}`);
                  const existing = this.index.getError(rt.pair.id, u.relPath);
                  this.putError(rt, {
                    filePath: u.relPath,
                    error: refusal,
                    retryCount: (existing?.retryCount ?? 0) + 1,
                    lastAttemptAt: Date.now(),
                    permanent: false,
                    kind: "upload",
                  });
                  continue;
                }
                const s = statsByPath.get(u.relPath) ?? null;
                const srv = commitRes.results.get(u.fileId);
                this.putFile(rt, {
                  remoteId: u.fileId,
                  remoteName: u.name,
                  remoteFolderId: u.folderId,
                  remoteSizeBytes: u.size,
                  remoteUpdatedAt: srv?.updatedAt ?? Math.floor(Date.now() / 1000),
                  remoteVersion: srv?.version ?? 1,
                  localPath: u.relPath,
                  localSizeBytes: s?.size ?? u.size,
                  localMtimeMs: s?.mtimeMs ?? Date.now(),
                  localCtimeMs: s?.ctimeMs,
                  onDisk: true,
                  contentHash: md5ByPath.get(u.relPath),
                  syncedAt: Date.now(),
                });
                this.dropError(rt, u.relPath);
              }
            });
          } catch (err: any) {
            if (err.message === "SESSION_EXPIRED") throw err;
            if (isRateLimitError(err)) throw err;
            await this.stopIfUnreachable(rt, err);
            // The bytes are in R2 but no row exists, so none of these files is
            // synced. Each gets a ledger row (it was only a console line, and
            // the batch then read as done in the UI); the next scan plans them
            // again because they still have no base record.
            console.error("[sync] Commit failed:", err.message);
            const now = Date.now();
            this.index.transaction(() => {
              for (const u of cChunk) {
                const existing = this.index.getError(rt.pair.id, u.relPath);
                this.putError(rt, {
                  filePath: u.relPath,
                  error: `Uploaded but not saved on the server: ${err.message}`,
                  retryCount: (existing?.retryCount ?? 0) + 1,
                  lastAttemptAt: now,
                  permanent: false,
                  kind: "upload",
                });
              }
            });
            rt.completedFilesInBatch = Math.max(0, rt.completedFilesInBatch - cChunk.length);
            this.log(pair.id, `Could not save ${cChunk.length.toLocaleString()} uploaded file${cChunk.length === 1 ? "" : "s"} on the server (${err.message}) - will retry`);
          }
          for (const conflict of movedOn) {
            await this.settleRefusedUpload(rt, conflict).catch((err: any) => {
              // Any other failure is listed with its file already.
              if (err?.message === "SESSION_EXPIRED" || isRateLimitError(err)) throw err;
            });
          }
        }
      }

    }
  }

  /**
   * Files the manifest skipped because the server already holds a file of
   * that name and size in that folder. None of them has a base record, so the
   * skip proves only a name and a size. Each is recorded as synced only when
   * the server's SHA-256 matches the local bytes; anything else (a different
   * file, no server hash, a failed lookup) is sent through the update door so
   * the cloud ends up holding the local bytes. Nothing here counts a file as
   * done without one of those two outcomes.
   */
  private async verifyManifestSkips(
    rt: PairRuntime,
    skipped: { relPath: string; name: string; size: number; folder_id: string | null; absPath: string }[],
    largeFiles: UploadEntry[],
  ): Promise<void> {
    const { pair } = rt;
    await runPool(skipped, () => this.hashConcurrency(), async (f) => {
      const entry: UploadEntry = { absPath: f.absPath, relPath: f.relPath, isNew: true, sizeBytes: f.size };
      let remote: RemoteFileInfo | null = null;
      let meta: ServerVersion | null = null;
      try {
        remote = await this.client.findFileInFolder(pair.workspaceId, f.folder_id, f.name, f.size);
        if (remote) meta = await this.client.getFileIntegrity(remote.id);
      } catch (err: any) {
        if (err?.message === "SESSION_EXPIRED" || isRateLimitError(err)) throw err;
        // Unverifiable is not verified: fall through to an upload.
      }
      if (remote && meta) {
        const found = await this.compareContent(f.absPath, meta);
        if (found?.same) {
          this.recordMatch(rt, f.relPath, { ...remote, folder_id: remote.folder_id ?? f.folder_id }, meta, found);
          rt.completedFilesInBatch++;
          rt.completedBytesInBatch += f.size;
          return;
        }
      }
      if (remote) {
        // Same name, different (or unknown) bytes: replace the server file
        // with a new version of it, guarded by the version just read so a
        // concurrent edit there is not overwritten blindly.
        entry.existingFileId = remote.id;
        entry.expectedVersion = meta && Number.isFinite(meta.version) ? meta.version : remote.current_version;
        entry.isNew = false;
        this.log(pair.id, `"${f.relPath}" has the same name and size as a file already on the server but not the same content - sending it as a new version`);
      }
      largeFiles.push(entry);
    }, () => this.stopped || (rt.status as SyncPairStatus) === "paused");
  }

  /** Upload large files individually with streaming through the Worker. */
  private async uploadLargeFiles(
    rt: PairRuntime,
    largeFiles: UploadEntry[],
  ): Promise<void> {
    if (largeFiles.length === 0) return;
    const { state } = rt;
    let rateLimitErr: Error | null = null;
    let sessionExpiredErr: Error | null = null;

    const paused = () => rt.status === "paused";
    const uploadOne = async (file: UploadEntry, idx: number): Promise<void> => {
      if (this.uploadGivenUp(rt, file.relPath)) return;

      try {
        await this.uploadLocalFile(rt, file.absPath, file.relPath, {
          existingFileId: file.existingFileId, expectedVersion: file.expectedVersion,
        });
        // One that waits for its folder keeps the row that says so.
        if (this.index.getError(rt.pair.id, file.relPath)?.kind !== "missing-parent") this.dropError(rt, file.relPath);
        rt.completedFilesInBatch++;
        rt.completedBytesInBatch += file.sizeBytes;
        this.emitStatus();
      } catch (err: any) {
        if (err.message === "SESSION_EXPIRED") {
          sessionExpiredErr = err;
          return;
        }
        if (isRateLimitError(err)) {
          rateLimitErr = err;
          const remaining = largeFiles.length - idx - 1;
          console.log(`[sync] Rate limited during large file upload. ${remaining} files remaining.`);
          return;
        }
        await this.stopIfUnreachable(rt, err);
        console.error(`[sync] upload failed for ${file.relPath}:`, err.message);
        const existing = this.index.getError(rt.pair.id, file.relPath);
        this.putError(rt, {
          filePath: file.relPath,
          error: err.message,
          retryCount: (existing?.retryCount ?? 0) + 1,
          lastAttemptAt: Date.now(),
          permanent: err.message.includes("permission") || err.message.includes("EPERM") || err.message.includes("quota"),
          kind: "upload",
        });
      }
    };

    // Large files are bandwidth-bound: extra parallel streams don't add
    // throughput on a saturated uplink, they only add bufferbloat (the
    // 2026-08-20 stress test took a whole wifi network down with the old
    // auto-scale to 8). The user's setting, under the budget's ceiling, is
    // the worker count, read live between files. The parts these files are
    // sent in share one limit in the same range (partConcurrencyFor).
    await runPool(
      largeFiles,
      () => this.transferLimit(),
      uploadOne,
      () => this.stopped || paused() || rateLimitErr !== null || sessionExpiredErr !== null,
    );

    // Propagate fatal errors after all workers finish
    if (sessionExpiredErr) throw sessionExpiredErr;
    if (rateLimitErr) {
      throw rateLimitErr;
    }
  }

  // ── Handle live local changes (push / push-safe modes) ────────────

  /**
   * The events that are about something the pair syncs. The watcher leaves the
   * others out before they exist, so a hit here is rare and worth an Activity
   * line, but an event is all it takes to send a file: the whole path is judged
   * again, before moves and deletions are looked for.
   */
  private withoutExcluded(pair: SyncPair, events: WatchEvent[]): WatchEvent[] {
    const leftOut = pathIgnoreTest(pair.localPath, pair.excludedPatterns);
    return events.filter((event) => {
      const relPath = toRelPath(pair.localPath, event.path);
      const isDir = event.type === "addDir" || event.type === "unlinkDir";
      const reason = leftOut(relPath, isDir);
      if (reason?.startsWith("excluded") || reason?.startsWith("virtual")) {
        this.log(pair.id, `Skipped ${isDir ? "folder" : "file"} "${relPath}" - ${reason}`);
      }
      return reason === null;
    });
  }

  private async handleLocalChanges(pairId: string, reported: WatchEvent[]): Promise<void> {
    const rt = this.runtimes.get(pairId);
    if (!rt || isParked(rt)) return;
    const events = this.withoutExcluded(rt.pair, reported);
    if (events.length === 0) return;

    if (rt.syncing) {
      // Buffer events (deduped by path) to process AFTER the current sync so
      // deletes and moves aren't lost - a plain rescan only re-finds additions.
      // Bounded by the resource budget, like the ops queue: each buffered
      // event holds a path string, and a low-memory machine overflowing to
      // one full rescan is cheaper than holding 200k of them.
      const QUEUE_CAP = Math.max(1_000, this.budget.opsHighWater);
      for (const ev of events) rt.queuedEvents.set(ev.path, ev);
      if (rt.queuedEvents.size > QUEUE_CAP) {
        // Too many buffered changes - drop detail, fall back to full rescan
        // (bounded memory). Two-way reconcile still catches deletes.
        rt.queuedEvents.clear();
        rt.queuedOverflow = true;
      }
      rt.queuedSync = true;
      return;
    }

    rt.syncing = true;
    rt.status = "syncing";
    this.beginSyncCycle(rt);
    this.emitStatus();
    /** Deletions of this batch that were found to be real; null before they are looked at. */
    let deletions: WatchEvent[] | null = null;

    try {
      // ── Move/rename detection (safe) ──
      // A local rename shows up as unlink(A) + add(B). Relocating the cloud
      // object beats re-uploading B and deleting A. But pairing purely by byte
      // size is dangerous: two unrelated files of equal size (extremely common
      // for 0-byte or round-sized files) get mis-paired - moving the WRONG
      // cloud object and never uploading B's real bytes (silent corruption),
      // and in push-safe silently breaking the "never lose cloud data" promise.
      // So we only treat unlink+add as a move when identity is PROVEN:
      //   • content-hash match (when a hash was recorded for A), or
      //   • an unambiguous 1:1 pairing by size and mtime at a non-trivial size.
      // Anything ambiguous falls back to the safe delete + re-upload path.
      const MIN_MOVE_SIZE = 4096;               // below this, just re-upload
      const MOVE_HASH_LIMIT = 64 * 1024 * 1024; // cap per-file hashing cost

      const unlinkEvents = new Map<string, WatchEvent>(); // relPath → event
      const addEvents = new Map<string, WatchEvent>();
      for (const event of events) {
        const relPath = toRelPath(rt.pair.localPath, event.path);
        if (event.type === "unlink") unlinkEvents.set(relPath, event);
        else if (event.type === "add") addEvents.set(relPath, event);
      }

      // Index adds by size ONCE (O(n)). The old code hashed a size-match search
      // inside a nested unlink×add loop, which turned a large-folder rename
      // (10k unlink + 10k add events) into ~10^8 stat() calls and froze the app.
      const addsBySize = new Map<number, { relPath: string; path: string; mtimeMs: number }[]>();
      const trackedUnlinkBySize = new Map<number, number>();
      const trackedUnlinks: { oldRel: string; record: import("./types").SyncFileRecord; remoteId: string; size: number }[] = [];
      for (const [newRel, addEv] of addEvents) {
        const s = await stat(longPath(addEv.path)).catch(() => null);
        if (!s || !s.isFile()) continue;
        const add = { relPath: newRel, path: addEv.path, mtimeMs: s.mtimeMs };
        const list = addsBySize.get(s.size);
        if (list) list.push(add);
        else addsBySize.set(s.size, [add]);
      }
      for (const [oldRel] of unlinkEvents) {
        const existing = this.lookupByPath(rt, oldRel);
        if (!existing) continue;
        const size = existing.record.localSizeBytes;
        trackedUnlinks.push({ oldRel, record: existing.record, remoteId: existing.remoteId, size });
        trackedUnlinkBySize.set(size, (trackedUnlinkBySize.get(size) ?? 0) + 1);
      }

      const moves = new Map<string, { relPath: string; mtimeMs: number }>(); // oldRelPath → the added file
      const handledPaths = new Set<string>();
      const claimedAdds = new Set<string>();
      // One hash per added file however many same-size unlinks ask for it:
      // a folder of N same-size files renamed at once used to hash each new
      // file once per unlink, N^2 reads.
      const addHashes = new Map<string, Promise<string | null>>();
      const hashAdd = (path: string): Promise<string | null> => {
        let h = addHashes.get(path);
        if (!h) {
          h = hashFile(longPath(path)).catch(() => null);
          addHashes.set(path, h);
        }
        return h;
      };
      for (const u of trackedUnlinks) {
        if (this.stopped || (rt.status as SyncPairStatus) === "paused") break;
        const candidates = (addsBySize.get(u.size) ?? []).filter(c => !claimedAdds.has(c.relPath));
        if (candidates.length === 0) continue;

        let matched: { relPath: string; path: string; mtimeMs: number } | null = null;
        if (u.record.contentHash && u.size <= MOVE_HASH_LIMIT) {
          // Prove identity by streaming content hash (low RAM) - safe at any
          // size, so small hashed files still get clean moves.
          for (const c of candidates) {
            const h = await hashAdd(c.path);
            if (h && h === u.record.contentHash) { matched = c; break; }
          }
        } else if (
          u.size >= MIN_MOVE_SIZE &&
          candidates.length === 1 &&
          trackedUnlinkBySize.get(u.size) === 1 &&
          !isAdoptedRecord(u.record) && candidates[0].mtimeMs === u.record.localMtimeMs
        ) {
          // No recorded hash (large or previously-downloaded file): accept only
          // a strictly unambiguous 1:1 pairing at a non-trivial size that kept
          // its mtime, as a move does. The size alone is no proof: one disk
          // image deleted and another one made is two files.
          matched = candidates[0];
        }

        if (matched) {
          moves.set(u.oldRel, matched);
          claimedAdds.add(matched.relPath);
          handledPaths.add(matched.relPath);
          handledPaths.add(u.oldRel);
        }
      }

      // Process detected moves via server move API
      for (const [oldRel, { relPath: newRel, mtimeMs }] of moves) {
        if (this.stopped || (rt.status as SyncPairStatus) === "paused") break;
        const existing = this.lookupByPath(rt, oldRel);
        if (!existing) continue;

        // A move into a folder the server does not have yet is deferred, not
        // redirected to the sync root. Both paths stay in handledPaths, so the
        // fall-through delete+re-upload does NOT run either: the remote copy
        // stays where it is until the folder exists, rather than being deleted
        // and re-uploaded to the wrong place.
        const newParent = resolveParentFolderId(newRel, {
          rootFolderId: rt.pair.remoteFolderId,
          folderIdFor: (p) => this.remoteFolderIdAt(rt, p),
        });
        if (!newParent.known) {
          this.waitForFolder(rt, newRel, newParent.parentRelPath);
          this.log(rt.pair.id, `Waiting to move "${oldRel}" - the folder "${newParent.parentRelPath}" is not on the server yet`);
          continue;
        }
        const newFolderId = newParent.folderId;
        const newFileName = newRel.split("/").pop()!;

        try {
          // Move to new folder
          await this.client.moveFile(existing.remoteId, newFolderId);
          // Rename if name changed
          const oldFileName = oldRel.split("/").pop()!;
          if (oldFileName !== newFileName) {
            await this.client.renameFile(existing.remoteId, newFileName);
          }
          // Write the moved record back. This used to mutate the object read
          // from the index and never persist it, so the index kept the OLD
          // path: a new file later saved at that path uploaded with this
          // file's id as existingFileId and overwrote it on the server. The
          // row is keyed by remote id, so one upsert moves its path key; the
          // error ledger is keyed by path, so both paths are cleared with it
          // (the block list is keyed by remote id and still describes these
          // bytes). The mtime is the one from before the comparison, so an
          // edit made since still shows.
          this.index.transaction(() => {
            this.putFile(rt, {
              ...existing.record,
              localPath: newRel,
              remoteFolderId: newFolderId,
              remoteName: newFileName,
              localMtimeMs: mtimeMs,
              onDisk: true,
              syncedAt: Date.now(),
            });
            this.dropError(rt, oldRel);
            this.dropError(rt, newRel);
          });
          this.log(rt.pair.id, `Moved: ${oldRel} → ${newRel}`);
        } catch (e: any) {
          if (e.message === "SESSION_EXPIRED") throw e;
          if (isRateLimitError(e)) throw e;
          await this.stopIfUnreachable(rt, e);
          if (isPermissionRefusal(e)) {
            // Same as the queued path: a refused move must not become a
            // delete + re-upload duplicate. Both paths stay in handledPaths so
            // the event loop below leaves them alone, and both are ledgered so
            // the next scan's uploaders and delete-remote skip them.
            this.recordRemoteRefusal(rt, newRel, "Move", e);
            this.recordRemoteRefusal(rt, oldRel, "Move", e);
            continue;
          }
          // Move failed - fall through to delete+re-upload in the normal event loop
          handledPaths.delete(oldRel);
          handledPaths.delete(newRel);
          moves.delete(oldRel);
        }
      }

      // ── Deletions are re-checked against the disk before anything else ──
      // A watcher unlink is not proof the file is gone. An editor's save
      // (unlink, then recreate) can straddle two batches, and on a case-
      // folding disk a case-only rename reports the old spelling as unlink.
      // Deleting on the server there loses version history (or the file).
      // So: the root must be there, the batch waits out a settle window
      // once, and each path is looked at again. Only a path still absent is
      // a deletion; one that is back is a change (or a case-only rename).
      const reappeared = new Set<string>();
      {
        const mode = rt.pair.syncMode || "push-safe";
        if (mode === "two-way" || mode === "push") {
          const candidates = events
            .filter((ev) => ev.type === "unlink" || ev.type === "unlinkDir")
            .map((ev) => toRelPath(rt.pair.localPath, ev.path))
            .filter((rel) => !handledPaths.has(rel));
          if (candidates.length > 0) {
            const rootProblem = await syncRootProblem(rt.pair.localPath);
            if (rootProblem) throw new SyncRootUnavailableError(rootProblem);
            await new Promise((r) => setTimeout(r, this.unlinkSettleMs));
            for (const rel of candidates) {
              if (!(await this.provenAbsent(rt, rel))) reappeared.add(rel);
              else if (await this.isInIcloud(rt, rel)) handledPaths.add(rel);
            }
            for (const rel of reappeared) {
              if (this.stopped || (rt.status as SyncPairStatus) === "paused") break;
              if (await this.applyCaseOnlyRename(rt, rel)) handledPaths.add(rel);
            }
          }
        }
      }

      // ── Mass-deletion valve (whole batch, before any delete is issued) ──
      // Chokidar reports a vanished tree as one unlink per file and one
      // unlinkDir per folder, in no fixed order; judging each event alone
      // meant most of the cloud copies were already deleted one by one before
      // a folder event could be looked at. Count what the WHOLE batch would
      // delete first. Over the threshold - an unplugged drive, a lost mount,
      // an accidental drag - the pair is held and the user decides.
      deletions = [];
      {
        const mode = rt.pair.syncMode || "push-safe";
        if (mode === "two-way" || mode === "push") {
          const deletionEvents = events
            .filter((ev): ev is Extract<WatchEvent, { type: "unlink" | "unlinkDir" }> => ev.type === "unlink" || ev.type === "unlinkDir")
            .map((ev) => ({ type: ev.type, relPath: toRelPath(rt.pair.localPath, ev.path) }))
            .filter((ev) => !handledPaths.has(ev.relPath) && !reappeared.has(ev.relPath));
          if (deletionEvents.length > 0) {
            const pairId = rt.pair.id;
            // ONE pass over the index for the whole batch. The callbacks
            // this replaced each materialised every tracked file per call,
            // so a 300-event batch over 5,000 files did ~1.5M row reads
            // before deciding anything (fix round 1, F3).
            const held = collectLocalDeletions(deletionEvents, this.indexSnapshot(rt));
            if (deletionDecision(held.files.length, this.index.countFiles(pairId)) === "confirm") {
              // The rest of this batch (adds, edits) is deliberately NOT
              // buffered: stopping the watcher drops its own debounced queue
              // too, so a partial replay would be a half-truth. Both decision
              // paths end in a full rescan instead, which re-derives every
              // add, edit and rename from the disk - see resumeAfterDecision.
              this.holdPendingDeletion(rt, held, deletionEvents).catch((e) => this.logSwallowed("holdPendingDeletion", e));
              return;
            }
            const gone = new Set(deletionEvents.map((ev) => ev.relPath));
            deletions = events.filter((ev) => (ev.type === "unlink" || ev.type === "unlinkDir") && gone.has(toRelPath(rt.pair.localPath, ev.path)));
            // Under the threshold: every removed folder in the batch is
            // applied in ONE pass (one range query per top-level folder, one
            // batch delete), not once per unlinkDir event, each of which
            // used to read the whole index.
            const dirEvents = deletionEvents.filter((ev) => ev.type === "unlinkDir");
            if (dirEvents.length > 0) {
              await this.deleteRemovedFolders(rt, collectLocalDeletions(dirEvents, this.indexSnapshot(rt)));
            }
          }
        }
      }

      const pendingUploads = new Map<string, { absPath: string; relPath: string }>();
      const undecided = this.undecidedPaths(rt);
      for (const event of events) {
        if (this.stopped || (rt.status as SyncPairStatus) === "paused") break;
        const relPath = toRelPath(rt.pair.localPath, event.path);

        // Skip events already handled as moves
        if (handledPaths.has(relPath)) continue;

        const mode = rt.pair.syncMode || "push-safe";

        // Back on disk after its unlink (see the re-check above): a folder
        // that is still there needs nothing, a file is a change.
        if (event.type === "unlinkDir" && reappeared.has(relPath)) continue;
        const asChange = event.type === "unlink" && reappeared.has(relPath);

        if (event.type === "addDir") {
          await this.makeRemoteFolder(rt, relPath);
        } else if (event.type === "add" || event.type === "change" || asChange) {
          // FIX: Suppress events triggered by our own downloads to prevent
          // download → re-upload → re-download infinite loop.
          if (this.isRecentDownload(event.path)) {
            continue;
          }

          // FIX: Also check if file matches stored state (mtime + size unchanged).
          // This catches cases where the TTL expired but the file is still our download.
          const existing = this.lookupByPath(rt, relPath);
          if (existing) {
            const s = await stat(longPath(event.path)).catch(() => null);
            if (s && s.mtimeMs === existing.record.localMtimeMs && s.size === existing.record.localSizeBytes) {
              continue; // File unchanged - event was triggered by our own write or metadata touch
            }
          }

          // Queued, then run through a bounded pool after this loop: one
          // upload at a time made a batch of many saved files one round trip
          // per file. Last event per path wins.
          pendingUploads.set(relPath, { absPath: event.path, relPath });
        } else if (event.type === "unlink" && (mode === "two-way" || mode === "push")) {
          // Delete from cloud only in full sync or push mode (not push-safe/backup)
          const found = this.lookupByPath(rt, relPath);
          const openErr = found ? this.index.getError(rt.pair.id, relPath) : undefined;
          const leftOverOf = found ? this.leftOverOf(rt, found.record) : null;
          if (found && leftOverOf) {
            this.forgetLeftOver(rt, found.record, leftOverOf);
            continue;
          }
          if (found && (neverMaterialisedLocally(found.record, openErr) || undecided.has(indexPathKey(relPath)))) {
            // Never on this computer (a download pending or failed, or a
            // version that waits for the user's answer): its absence is not
            // the user's deletion. The cloud copy stays.
            this.recordDeletionNotSent(rt, relPath, openErr);
            continue;
          }
          if (found) {
            try {
              await this.client.deleteFile(found.remoteId);
              this.dropFile(rt, found.remoteId);
              this.dropError(rt, relPath);
              console.log(`[sync] Deleted remote: ${relPath}`);
            } catch (e: any) {
              if (isRateLimitError(e)) throw e;
              if (e.message === "SESSION_EXPIRED") throw e;
              await this.stopIfUnreachable(rt, e);
              // The row stays: dropping it would make the cloud copy read as
              // new next cycle. Ledgered so the Sync page shows the refusal.
              this.recordRemoteRefusal(rt, relPath, "Delete", e);
            }
          }
        } else if (event.type === "unlinkDir" && (mode === "two-way" || mode === "push")) {
          // Applied above for the whole batch (deleteRemovedFolders).
          continue;
        }
        // push-safe: skip deletes (backup mode - never delete from cloud)
      }

      // The batch's uploads, after its folder creations and deletions (the
      // order the old loop effectively had for a path's own events, since an
      // upload of a file deleted later in the batch fails on its stat).
      await runPool([...pendingUploads.values()], () => this.transferLimit(), async ({ absPath, relPath }) => {
        // Skip files that are still being written (a later change event will
        // re-trigger once they settle) - avoids backing up partial content.
        if (!(await this.isFileStable(absPath))) return;
        try {
          await this.uploadLocalFile(rt, absPath, relPath);
        } catch (upErr: any) {
          // Don't let one file's transient upload failure abandon the rest of
          // the batch. Session/rate-limit errors are fatal for the cycle
          // (re-thrown so the outer handler pauses the pair); everything else
          // is recorded per-file and we move on.
          if (upErr.message === "SESSION_EXPIRED") throw upErr;
          if (isRateLimitError(upErr)) throw upErr;
          await this.stopIfUnreachable(rt, upErr);
          console.error(`[sync] upload failed for ${relPath}:`, upErr.message);
          const existing = this.index.getError(rt.pair.id, relPath);
          this.putError(rt, {
            filePath: relPath,
            error: upErr.message,
            retryCount: (existing?.retryCount ?? 0) + 1,
            lastAttemptAt: Date.now(),
            permanent: upErr.message.includes("permission") || upErr.message.includes("EPERM") || upErr.message.includes("quota"),
            kind: "upload",
          });
        }
      }, () => this.stopped || (rt.status as SyncPairStatus) === "paused");

      await this.forgetGoneFolders(rt);
      if (this.stopped || (rt.status as SyncPairStatus) === "paused") return;

      this.finishRun(rt);
      this.putPairMeta(rt, { lastFullSyncAt: Date.now() });
    } catch (err: any) {
      if (this.stopped || (rt.status as SyncPairStatus) === "paused") return;
      // The scan finds the rest of the batch again, except for what is no
      // longer there to be found. Each deletion is checked anew by then. When
      // the folder is what failed, only those that were checked before count.
      const owed = deletions ?? (endsTheRun(err) ? events.filter((ev) => ev.type === "unlink" || ev.type === "unlinkDir") : []);
      for (const ev of owed) if (!rt.queuedEvents.has(ev.path)) rt.queuedEvents.set(ev.path, ev);
      this.oweScan(rt);
      this.failRun(rt, err);
    } finally {
      this.endRun(rt);
      this.replayQueued(rt);
    }
  }

  /**
   * The deletion guard's view of the tracked tree, answered by the index
   * (path lookups and range scans) instead of a snapshot of every row.
   */
  private indexSnapshot(rt: PairRuntime): TrackedSnapshot {
    const pairId = rt.pair.id;
    const strip = (prefix: string): string => prefix.replace(/\/$/, "");
    // A row whose file never reached this computer is not something the user
    // deleted, so it is left out of every deletion this view feeds.
    const errorAt = this.errorLookup(rt);
    const undecided = this.undecidedPaths(rt);
    const local = (f: SyncFileRecord): boolean =>
      !neverMaterialisedLocally(f, errorAt(f.localPath)) && !undecided.has(indexPathKey(f.localPath));
    return {
      fileByPath: (relPath) => {
        const f = this.index.getFileByPath(pairId, relPath);
        return f && local(f) ? f : undefined;
      },
      filesUnder: (prefix) => this.index.listFilesUnder(pairId, strip(prefix)).filter(local),
      foldersUnder: (prefix) => this.index.listFoldersUnder(pairId, strip(prefix)),
      hasFolder: (relPath) => this.index.getFolder(pairId, relPath) !== undefined,
    };
  }

  /**
   * Paths with an open conflict, as index keys. The server's version of such
   * a file was never on this computer, so deleting the local one says nothing
   * about it: it stays there until the user has decided.
   */
  private undecidedPaths(rt: PairRuntime): Set<string> {
    const mine = this.conflicts.list().filter((c) => c.pairId === rt.pair.id);
    return new Set(mine.map((c) => indexPathKey(toRelPath(rt.pair.localPath, c.localPath))));
  }

  /**
   * The pair's open errors by path, read once on first use. The ledger is
   * small (capped by retries and pruning), so one read beats a query per
   * file in a large deletion.
   */
  private errorLookup(rt: PairRuntime): (relPath: string) => SyncFileError | undefined {
    let byPath: Map<string, SyncFileError> | null = null;
    return (relPath) => {
      if (!byPath) {
        byPath = new Map();
        if (this.index.countErrors(rt.pair.id) > 0) for (const e of this.index.iterErrors(rt.pair.id)) byPath.set(e.filePath, e);
      }
      return byPath.get(relPath);
    };
  }

  /** Delete the cloud copies of every file under folders removed locally. */
  private async deleteRemovedFolders(rt: PairRuntime, held: { files: { remoteId: string; localPath: string }[]; folders: string[] }): Promise<void> {
    // A file already refused permanently is not asked again (same rule as
    // delete-remote); its row stays.
    const toDelete = held.files.filter((f) => {
      const record = this.index.getFileById(rt.pair.id, f.remoteId);
      const leftOverOf = record ? this.leftOverOf(rt, record) : null;
      if (record && leftOverOf) this.forgetLeftOver(rt, record, leftOverOf);
      return !leftOverOf && !this.index.getError(rt.pair.id, f.localPath)?.permanent;
    });
    if (toDelete.length > 0) {
      try {
        const result = await this.client.deleteFilesBatch(rt.pair.workspaceId, toDelete.map((d) => d.remoteId));
        this.reconcileBatchDelete(rt, toDelete, result);
        const handled = result.deleted + (result.alreadyGoneIds?.length ?? 0);
        this.log(rt.pair.id, handled >= toDelete.length
          ? `Deleted ${toDelete.length} files remotely (folder removed)`
          : `Deleted ${handled} of ${toDelete.length} files remotely (folder removed); the rest were not yours to delete`);
      } catch (e: any) {
        if (isRateLimitError(e)) throw e;
        if (e.message === "SESSION_EXPIRED") throw e;
        await this.stopIfUnreachable(rt, e);
        // Refused as a whole (a 403 covers every id in the batch). No row is
        // dropped, so nothing reads as new next cycle; each file carries the
        // refusal instead, and delete-remote skips them.
        console.error(`[sync] Batch delete failed: ${e.message}`);
        for (const { localPath } of toDelete) this.recordRemoteRefusal(rt, localPath, "Delete", e);
      }
    }
    // Folder rows go with their tree.
    this.index.transaction(() => {
      for (const rel of held.folders) this.dropFolder(rt, rel);
    });
  }

  // ── Handle remote changes (pull / pull-safe modes) ────────────────

  private async handleRemoteChanges(pairId: string, snapshot: RemoteSnapshot | SqliteRemoteStore): Promise<void> {
    const rt = this.runtimes.get(pairId);
    if (!rt || isParked(rt) || !isDownloadOnly(rt.pair)) return;
    const mode = rt.pair.syncMode;
    if (rt.syncing) {
      // A snapshot that arrives mid-run used to be dropped, and an idle
      // poller does not send the same state twice, so a remote change could
      // wait for the NEXT change to be applied. Keep the newest one.
      rt.remotePending = snapshot;
      return;
    }
    let failed = false;
    const store = isRemoteListing(snapshot) && snapshot.listingKind === "sqlite" ? (snapshot as SqliteRemoteStore) : null;
    // Changes recorded while this pass runs belong to the next one.
    const seqAtStart = store?.maxChangeSeq() ?? 0;
    if (store && rt.pair.allowSensitive !== true) this.foldersOf(rt).look(store);
    const genAtStart = store?.listingGeneration() ?? 0;
    let passWasFull = true;
    let completed = false;
    /** A file could not be compared for now: the next pass visits it again. */
    let lookAgain = false;

    rt.syncing = true;
    rt.status = "syncing";
    this.beginSyncCycle(rt);
    this.emitStatus();


    try {
      const rootProblem = await syncRootProblem(rt.pair.localPath);
      if (rootProblem) throw new SyncRootUnavailableError(rootProblem);
      // The listing as paths, from either holder: the SQLite store (what the
      // poller keeps) or a plain snapshot. Paths come from the shared
      // builder's rules, so an unknown folder_id is reported rather than
      // resolved to the sync root. Only listed files whose base row is
      // missing or out of step can need anything (pull-plan.ts); every other
      // listed file is a no-op for this pass, so it is not visited.
      const listing = toListing(snapshot, rt.pair.remoteFolderId);
      const pullBase: PullBase = {
        getFileById: (id) => this.index.getFileById(rt.pair.id, id),
        iterFiles: () => this.index.iterFiles(rt.pair.id),
      };
      // A delta pass plans from the change set alone. Valid only when the
      // last pass finished with everything else in step: no failed pass
      // since, no full listing since (a full listing can bring back or
      // re-list anything), not the pair's first listing, and not too many
      // passes in a row (a periodic full selection retries whatever a pass
      // skipped without failing: a conflict, an unknown parent, a collision).
      const plan = rt.pullPlan;
      const wantsAll = rt.pullAll === true;
      rt.pullAll = false;
      let changedIds: string[] | null = null;
      if (store && plan && !wantsAll && !plan.needsFull && plan.lastGen === genAtStart
          && !store.allDirty() && plan.deltaPasses < PULL_FULL_SELECTION_EVERY) {
        const changes = store.changes(PULL_MAX_DELTA_CHANGES + 1);
        // A folder with another path takes its files along, and none of them
        // is among the changes.
        const folderMoved = changes.some((c) => c.kind === "folder" && c.oldPath !== null
          && (store.folderPaths().get(c.remoteId) ?? c.oldPath) !== c.oldPath);
        if (changes.length <= PULL_MAX_DELTA_CHANGES && !folderMoved) {
          changedIds = changes.filter((c) => c.kind === "file" && c.seq <= seqAtStart).map((c) => c.remoteId);
        }
      }
      passWasFull = changedIds === null;
      if (passWasFull) {
        this.clearUnknownParentErrors(rt);
        // Said again below when it is still true.
        rt.notices.delete("deletions-held");
        // A row that was only ever read from the server's listing says "in
        // step" about a file that may not be here (an upload pair switched
        // over, or an upload scan an older version ran on this pair). Without
        // the row the file counts as new: an empty path is filled, and a file
        // that is there is compared, never written over.
        const neverHere = this.index.deleteUnconfirmedFiles(rt.pair.id);
        if (neverHere > 0) this.log(rt.pair.id, `${neverHere.toLocaleString()} file${neverHere === 1 ? " was" : "s were"} recorded here but never arrived - checking ${neverHere === 1 ? "it" : "them"} again`);
      }
      const unresolved: RemoteFileInfo[] = [];
      // The two-way reconciler drops excluded remote paths; this pass never
      // did, so a pull or pull-safe pair downloaded `.git/hooks/pre-commit`
      // straight into an excluded local `.git` (bounty 2026-11-07, recheck
      // 2026-11-11). Ignored files are left out of every step below.
      const isIgnored = (relPath: string): boolean => this.remotePathIgnored(rt, relPath, false);
      const ignoredListed = (f: ListedFile): boolean => f.relPath !== null && isIgnored(f.relPath);

      // Remote names that fold to one local path (macOS, Windows) would land
      // on one file, the second download over the first. Same rule as the
      // reconciler: every member of a group is left alone and reported.
      const delta = changedIds !== null
        ? pullDelta(store!, (ids) => this.index.getFilesByIds(rt.pair.id, ids), changedIds, isIgnored, pathKey)
        : null;
      // A delta pass keeps the collision errors it did not look at (it saw
      // only its own keys); a full selection rebuilds them all.
      if (!delta) this.clearCaseCollisionErrors(rt);
      const collisions = delta ? delta.collisions : pullCollisions(listing, isIgnored, FOLDS_CASE);
      const collidedIds = new Set<string>();
      for (const group of collisions) for (const m of group) collidedIds.add(m.remoteId);
      if (collisions.length > 0) this.recordCaseCollisions(rt, collisions);

      // Before anything is fetched: the name one file gives up may be the one
      // the next file gets.
      const waits = await this.followRenames(rt, delta ? delta.outOfStep : pullOutOfStep(listing, pullBase),
        (f) => collidedIds.has(f.id) || ignoredListed(f));

      // Guard disk space up-front - pull can otherwise fill the volume. A
      // delta pass already holds its (few) files; a full selection streams
      // the join once for the sum and once more below to download, rather
      // than holding every out-of-step file. A SQL SUM over the join would
      // count ignored and colliding files too, which are never downloaded,
      // and could refuse a pass forever on a nearly full disk.
      // A file that has something in its place is compared first, and asks for
      // its own room if it has to be fetched after all.
      let neededBytes = 0;
      for (const f of delta ? delta.outOfStep : pullOutOfStep(listing, pullBase)) {
        if (collidedIds.has(f.id) || ignoredListed(f) || waits.has(f.id)) continue;
        const existing = this.index.getFileById(rt.pair.id, f.id);
        if (existing && !changedSince(f, existing)) continue;
        const here = f.relPath === null ? null : await this.statOrNull(join(rt.pair.localPath, f.relPath));
        if (here && !this.mayOverwrite(rt, existing, f.relPath!, here)) continue;
        neededBytes += f.info.size_bytes;
      }
      await this.ensureDiskSpace(rt.pair.localPath, neededBytes);

      // A file deleted on the server and uploaded again comes back under a new
      // id. Read by its old row, the file here is the deleted one.
      const forgetReplaced = (relPath: string, remoteId: string): void => {
        for (const r of this.index.listFilesAtPath(rt.pair.id, relPath)) {
          if (r.remoteId !== remoteId && !listing.hasFile(r.remoteId)) this.dropFile(rt, r.remoteId);
        }
      };

      // Download new/changed remote files
      const landed = this.openLandedBatch(rt);
      let matched = 0;
      let failedInARow = 0;
      try {
        for (const listed of delta ? delta.outOfStep : pullOutOfStep(listing, pullBase)) {
          if (this.stopped || (rt.status as SyncPairStatus) === "paused") break;
          const remoteId = listed.id;
          const file = listed.info;
          if (collidedIds.has(remoteId) || ignoredListed(listed) || waits.has(remoteId)) continue;
          const existing = this.index.getFileById(rt.pair.id, remoteId);
          // A file whose folder is not in this snapshot: keep a previously
          // synced copy at its last known path (content may still update in
          // place); a never-seen file waits for its folder.
          const resolved = listed.relPath ?? undefined;
          if (resolved === undefined) {
            if (!existing) { unresolved.push(file); continue; }
          }
          const relPath = resolved ?? existing!.localPath;
          // The last known path of a file whose folder is missing may itself
          // be excluded now (or always was, for `.git`).
          if (this.remotePathIgnored(rt, relPath, false)) continue;

          const absPath = join(rt.pair.localPath, relPath);
          if (!existing || changedSince(listed, existing)) {
            // In a delta pass it is here because it changed: a new start.
            if (!delta && this.downloadGivenUp(rt, relPath, file)) continue;
            const ownsTarget = !!existing && pathKey(existing.localPath) === pathKey(relPath);
            let fetching = false;
            const conflictWith = (here: LocalCopy | null): SyncConflict => ({
              id: `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
              pairId: rt.pair.id,
              localPath: absPath,
              remoteName: file.name,
              remoteId: file.id,
              localMtimeMs: here?.mtimeMs ?? existing?.localMtimeMs ?? 0,
              remoteUpdatedAt: file.updated_at,
              localSizeBytes: here?.size ?? existing?.localSizeBytes ?? 0,
              remoteSizeBytes: file.size_bytes,
              detectedAt: Date.now(),
            });
            try {
              let here = await this.statOrNull(absPath);
              if (here && !this.mayOverwrite(rt, existing, relPath, here)) {
                if (this.conflicts.hasPath(rt.pair.id, absPath)) continue; // waiting for the user already
                const found = await this.recordIfSame(rt, file, absPath, relPath);
                if (found === "same") {
                  matched++;
                  forgetReplaced(relPath, remoteId);
                }
                if (found === "unclear") lookAgain ||= (this.index.getError(rt.pair.id, relPath)?.retryCount ?? 0) < MAX_FILE_RETRIES;
                if (found !== "different") continue;
                if (this.stopped || (rt.status as SyncPairStatus) === "paused") break;
                if (keepsBoth(rt.pair)) await this.ensureDiskSpace(rt.pair.localPath, file.size_bytes);
                this.log(rt.pair.id, ownsTarget
                  ? `"${relPath}" was edited here since it was last synced and the server has a newer copy - keeping your edit and treating it as a conflict`
                  : `"${relPath}" already exists here and is not this synced file - keeping your file and treating it as a conflict`);
                await this.raiseConflict(rt, conflictWith(here));
                // Moved aside, it left its name to the server's version, which
                // is fetched right away. Anything else is the user's to decide.
                here = await this.statOrNull(absPath);
                if (here) continue;
                // So the file that is here under its old name can have it.
                if (existing && !ownsTarget && await this.renameLikeServer(rt, listed, existing) === "moved") {
                  if (!changedSince(listed, this.index.getFileById(rt.pair.id, remoteId)!)) continue;
                  here = await this.statOrNull(absPath);
                }
              }
              // The file as it was at this decision: only a save landing DURING
              // the download is refused. A path that is empty by then is safe
              // to fill.
              const decided = here;
              fetching = true;
              await this.downloadRemoteFile(rt, file, absPath, relPath, async () => {
                const now = await this.statOrNull(absPath);
                if (now && (!decided || !localMatchesRecord(now, baselineFromStat(decided)))) {
                  throw new LocalChangedDuringDownloadError(relPath);
                }
              }, landed);
              failedInARow = 0;
              forgetReplaced(relPath, remoteId);
            } catch (error) {
              if (error instanceof UnsafeSyncPathError) {
                this.recordUnsafePath(rt, relPath, error);
                continue;
              }
              if (error instanceof LocalChangedDuringDownloadError) {
                this.log(rt.pair.id, ownsTarget
                  ? `"${relPath}" was edited here while the server copy was downloading - keeping your edit and treating it as a conflict`
                  : `"${relPath}" already exists here and is not this synced file - keeping your file and treating it as a conflict`);
                await this.raiseConflict(rt, conflictWith(await this.statOrNull(absPath)));
                continue;
              }
              // What stops every file ends the run. A download that fails for
              // another reason costs this file only: the ones behind it used
              // to wait for it, for ever.
              if (!fetching || endsTheRun(error) || isDiskFull(error)) throw error;
              this.recordFailedDownload(rt, relPath, error instanceof Error ? error.message : String(error));
              if (++failedInARow === MAX_FAILED_DOWNLOADS_IN_A_ROW) throw error;
              lookAgain ||= (this.index.getError(rt.pair.id, relPath)?.retryCount ?? 0) < MAX_FILE_RETRIES;
            }
          }
        }
      } finally {
        await this.closeLandedBatch(rt, landed);
        if (matched > 0) this.log(rt.pair.id, `${matched.toLocaleString()} file${matched === 1 ? " was" : "s were"} here already, the same as on the server - recorded as synced`);
      }
      if (unresolved.length > 0) this.recordUnknownParents(rt, unresolved);

      // Handle remote deletions (only in pull, not pull-safe).
      // Safety check: if the snapshot has significantly fewer files than stored
      // state, skip deletions to avoid data loss from incomplete snapshots
      // (e.g., API pagination errors or network interruptions).
      if (mode === "pull") {
        const storedCount = this.index.countFiles(rt.pair.id);
        // Only the rows the listing lost: counted first (one anti-join), and
        // read a page at a time only once the valve lets them through.
        // Rows under a folder the server reports as locked are not gone
        // (F07): kept on disk, left out of the count and of the deletions.
        // This pair has no folder rows, unless it had another mode before:
        // the store knows which folders were in the locked one.
        const withheldIds = listing.withheldIds?.() ?? withheldFolders(rt.pair.workspaceId, rt.pair.remoteFolderId);
        const withheld = withheldPaths(withheldIds, rt.pair.remoteFolderId, this.index.iterFolders(rt.pair.id), indexPathKey);
        const isWithheld = (r: SyncFileRecord): boolean =>
          listing.isWithheld?.(r.remoteFolderId) === true || isUnderWithheld(r.localPath, withheld, indexPathKey);
        // Without the rows that were replaced above: those files are here.
        const gone = delta?.notListed.filter((r) => this.index.getFileById(rt.pair.id, r.remoteId) !== undefined);
        let missingCount = gone ? gone.length : pullNotListedCount(listing, pullBase);
        if (withheldIds.size > 0) {
          let kept = 0;
          for (const page of gone ? [gone] : pullNotListedPages(listing, pullBase)) {
            for (const record of page) if (isWithheld(record)) kept++;
          }
          missingCount -= kept;
          if (kept > 0) this.reportSuppressedDeletions(rt, kept, "withheld");
        }

        // An implausible share of the tracked files missing from the snapshot
        // (cumulative over this pair's recent local deletions, F21) means the
        // snapshot is incomplete (the same valve the reconciler and the
        // watcher path use).
        const snapshotLooksIncomplete = missingCount > 0
          && exceedsDeletionThreshold(missingCount, storedCount + this.countRenamedElsewhere(rt), localDeletionLedger.recent(rt.pair.id));
        let arrivedHere: { files: Arrivals | null } | undefined;

        if (snapshotLooksIncomplete) {
          console.warn(
            `[sync] Skipping pull deletions: ${missingCount}/${storedCount} files missing from snapshot. ` +
            `This likely indicates an incomplete remote snapshot.`,
          );
          // Silently withholding work is the same defect as claiming work that
          // did not happen - say so where the user can see it.
          this.reportSuppressedDeletions(rt, missingCount, "over-threshold");
        } else {
          const pages = gone ? [gone] : pullNotListedPages(listing, pullBase);
          for (const page of pages) for (const record of page) {
            const id = record.remoteId;
            if (this.stopped || (rt.status as SyncPairStatus) === "paused") break;
            // Locked, not deleted; or back in a listing that finished since.
            if (isWithheld(record) || listing.hasFile(id)) continue;
            // The planner's rule: an id that is gone never acts on a path that
            // belongs to another file the server still has.
            if (listing.filesAtKey(pathKey(record.localPath)).some((f) => f.id !== id)
              || this.index.listFilesAtPath(rt.pair.id, record.localPath).some((r) => r.remoteId !== id && listing.hasFile(r.remoteId))) {
              this.dropFile(rt, id);
              continue;
            }
            // A row under a path this pair now ignores is forgotten, never
            // acted on: the local file there is out of sync's hands.
            if (this.remotePathIgnored(rt, record.localPath, false)) {
              this.dropFile(rt, id);
              continue;
            }
            const absPath = join(rt.pair.localPath, record.localPath);
            // The same protection the download side gives a local edit: a
            // file that no longer matches its record was changed here, and on
            // a download-only pair that edit exists nowhere else. It is kept
            // and forgotten (the row is dropped, so it is just a local file
            // now) rather than sent to the trash with the server's deletion.
            const check = await this.checkBeforeLocalDelete(rt, record);
            if (check === "unsafe" || check === "unreadable") continue; // retried next poll
            if (check === "changed") {
              this.log(rt.pair.id, `Kept "${record.localPath}" - it was deleted on the server but changed here since it was last synced`);
              this.dropFile(rt, id);
              this.dropError(rt, record.localPath);
              continue;
            }
            try {
              const renamed = check === "unchanged"
                ? await this.renamedElsewhere(rt, { type: "delete-local", localPath: absPath, record }, () => (arrivedHere ??= { files: this.arrivals(rt) }).files)
                : null;
              if (renamed) {
                await this.executeActions(rt, [renamed]);
                continue;
              }
              const how = check === "unchanged" ? await this.removeLocalFile(rt, absPath) : "missing";
              this.dropFile(rt, id);
              this.dropError(rt, record.localPath);
              localDeletionLedger.record(rt.pair.id);
              console.log(`[sync] Deleted local (${how}): ${record.localPath}`);
            } catch (error: any) {
              if (error?.message === "SESSION_EXPIRED" || isRateLimitError(error)) throw error;
              this.recordLocalDeletionFailure(rt, record.localPath, error);
            }
          }
        }
      }

      if (this.stopped || (rt.status as SyncPairStatus) === "paused") return;

      this.pruneStaleErrors(rt);
      this.forgetUnlisted(rt, listing);
      this.finishRun(rt);
      this.putPairMeta(rt, { lastFullSyncAt: Date.now(), lastRemotePollAt: Date.now() });
      completed = true;
      rt.pullPlan = store
        ? { lastGen: passWasFull ? genAtStart : rt.pullPlan!.lastGen, deltaPasses: passWasFull ? 0 : rt.pullPlan!.deltaPasses + 1, needsFull: lookAgain }
        : undefined;
    } catch (err: any) {
      if (this.stopped || (rt.status as SyncPairStatus) === "paused") return;
      failed = true;
      this.failRun(rt, err);
    } finally {
      // Consume the change rows up to where this pass started: a change
      // recorded meanwhile is the next pass's (a delta pass plans from
      // them). A pass that did not finish consumes them too, and marks the
      // next one a full selection, so nothing it skipped is lost.
      if (!completed && rt.pullPlan) rt.pullPlan.needsFull = true;
      if (store) {
        try { store.consumeChanges(seqAtStart, passWasFull); } catch (e) { this.logSwallowed("consumeChanges", e); }
      }
      this.endRun(rt);
      const pending = rt.remotePending ?? null;
      rt.remotePending = null;
      if (pending && !failed && !this.stopped && this.runtimes.get(pairId) === rt && (rt.status as SyncPairStatus) === "idle") {
        // Newer state arrived during this run: apply it now.
        void this.handleRemoteChanges(pairId, pending);
      } else if (failed || pending || lookAgain) {
        // Not retried in a loop (a full disk would spin), but not dropped
        // either: the next scheduled poll delivers its snapshot even if the
        // server has not changed since.
        rt.poller?.redeliverNext();
      }
      if (rt.repollAfterSync) {
        rt.repollAfterSync = false;
        this.pollSoon(rt);
      }
    }
  }

  /**
   * Rename here what was renamed or moved on the server. Returns the files
   * that have to wait: only their name changed, and they cannot be moved just
   * now (open in another app, for example).
   */
  private async followRenames(rt: PairRuntime, files: Iterable<ListedFile>, skip: (f: ListedFile) => boolean): Promise<Set<string>> {
    const waits = new Set<string>();
    /** Files whose new place is taken, by that place. */
    const byPlace = new Map<string, ListedFile>();
    let moved = 0;
    for (const file of files) {
      for (let next: ListedFile | undefined = file; next;) {
        if (this.stopped || (rt.status as SyncPairStatus) === "paused") return waits;
        const record = next.relPath === null || skip(next) ? undefined : this.index.getFileById(rt.pair.id, next.id);
        if (!record || record.localPath === next.relPath) break;
        const went = await this.renameLikeServer(rt, next, record);
        this.markProgress(rt);
        if (went === "taken") byPlace.set(pathKey(next.relPath!), next);
        if (went === "busy" && isSameVersion(next, record)) waits.add(next.id);
        if (went !== "moved") break;
        moved++;
        // Another file may be waiting for the name this one had.
        const free = pathKey(record.localPath);
        next = byPlace.get(free);
        byPlace.delete(free);
      }
    }
    if (moved > 0) this.log(rt.pair.id, `${moved.toLocaleString()} file${moved === 1 ? " was" : "s were"} renamed or moved on the server - did the same here`);
    if (waits.size > 0) this.log(rt.pair.id, `${waits.size.toLocaleString()} file${waits.size === 1 ? "" : "s"} could not be renamed here yet (in use, or not allowed) - will try again`);
    return waits;
  }

  /**
   * A file that has another name or folder on the server goes along here, so
   * that it is not fetched again beside itself. Only the very file that was
   * synced, and only to a free place: one that was edited stays where it is.
   */
  private async renameLikeServer(rt: PairRuntime, listed: ListedFile, record: SyncFileRecord): Promise<"moved" | "kept" | "taken" | "busy"> {
    const from = record.localPath;
    const to = listed.relPath!;
    // The file at the old place may be another one's by now.
    if (isAdoptedRecord(record) || this.index.getFileByPath(rt.pair.id, from)?.remoteId !== record.remoteId) return "kept";
    const look = { kind: "file", createParents: false, allowMissingParents: true } as const;
    try {
      this.assertRemoteWritable(rt, to, false);
      const oldPath = await prepareSafeSyncPath(rt.pair.localPath, from, look);
      const here = oldPath && await this.statOrNull(oldPath);
      if (oldPath && here) {
        if (!localMatchesRecord(here, record)) return "kept";
        const newPath = await prepareSafeSyncPath(rt.pair.localPath, to, { kind: "file", createParents: true });
        if (await occupiedByOtherFile(longPath(oldPath), longPath(newPath))) return "taken";
        await moveNoReplace(longPath(oldPath), longPath(newPath));
      } else {
        // It was put at the new place by hand already, or it was removed
        // here. Only its row goes along then.
        const newPath = await prepareSafeSyncPath(rt.pair.localPath, to, look);
        const there = newPath && await this.statOrNull(newPath);
        if (there ? !localMatchesRecord(there, record) : changedSince(listed, record)) return "kept";
      }
      this.index.transaction(() => {
        // Size and date stay those of the file that was synced: an edit saved
        // in this very moment goes on counting as one.
        this.putFile(rt, {
          ...record,
          localPath: to,
          remoteName: listed.name,
          remoteFolderId: listed.folderId,
          // When its content changed as well, that is still to be fetched.
          ...(isSameVersion(listed, record) ? { remoteUpdatedAt: listed.updatedAt } : {}),
          syncedAt: Date.now(),
        });
        this.dropError(rt, from);
        this.dropError(rt, to);
      });
      return here ? "moved" : "kept";
    } catch (error) {
      if (error instanceof UnsafeSyncPathError) return "kept"; // the download names the reason
      return (error as NodeJS.ErrnoException)?.code === "EEXIST" ? "taken" : "busy";
    }
  }

  /**
   * Whether a download may replace the file that is at its place here.
   *
   * Only a file's own tracked path may be overwritten. A server-side rename
   * onto another name lands on a path this record never owned: an untracked
   * local file there, or another record's file, is the user's, whatever the
   * conflict strategy. Last-write-wins used to download straight over it.
   *
   * On its own path it is strategy-aware, like the planner's both-edited
   * case: a file the user edited since the last sync is never discarded under
   * keep-both, even on a download-only pair (every local edit there is
   * unsynced for good). A row that only says what the server has vouches for
   * no file here, whatever its size.
   */
  private mayOverwrite(rt: PairRuntime, existing: SyncFileRecord | undefined, relPath: string, here: LocalCopy): boolean {
    if (!existing || pathKey(existing.localPath) !== pathKey(relPath)) return false;
    return !keepsBoth(rt.pair) || (!isAdoptedRecord(existing) && localMatchesRecord(here, existing));
  }

  /**
   * A listed file whose place here is taken. The same content is recorded as
   * synced, as two-way does: a folder that was filled before (a copy, a
   * reinstall, a download the app was closed on) is not fetched again beside
   * itself. "unclear" leaves the file as it is and lists the reason. A
   * request that fails is thrown and ends the pass: no answer must never read
   * as "another file".
   */
  private async recordIfSame(rt: PairRuntime, file: RemoteFileInfo, absPath: string, relPath: string): Promise<"same" | "different" | "unclear"> {
    // A link, or a folder by that name, is no copy of the file.
    await prepareSafeSyncPath(rt.pair.localPath, relPath, { kind: "file", createParents: false });
    const here = await this.statOrNull(absPath);
    if (here?.size !== file.size_bytes) return "different";
    let found: ContentCheck = null;
    let problem = "the server gave no answer";
    rt.statusText = "Comparing with server...";
    this.markProgress(rt);
    this.emitStatus();
    try {
      const server = await this.client.getFileIntegrity(file.id);
      if (server && !server.contentHash && here.size > 0) {
        // It never hashed this version, so the date has to say: the server
        // keeps the one the file had where it came from, in whole seconds.
        const sameDate = server.sizeBytes === here.size && server.updatedAt === file.updated_at
          && file.source_modified_at != null && sourceMtimeSeconds(here.mtimeMs) === file.source_modified_at;
        found = sameDate ? { same: true, size: here.size, mtimeMs: here.mtimeMs } : { same: false };
      } else if (server) {
        found = await this.compareContent(absPath, server);
        problem = "it is in use, or cannot be read";
      }
      if (server && found?.same) this.recordMatch(rt, relPath, file, server, found);
    } finally {
      rt.statusText = "";
    }
    if (found?.same) return "same";
    if (found) {
      this.dropError(rt, relPath);
      return "different";
    }
    this.putError(rt, {
      filePath: relPath,
      error: `Could not compare this file with the server's version: ${problem}. It stays as it is until that works.`,
      retryCount: (this.index.getError(rt.pair.id, relPath)?.retryCount ?? 0) + 1,
      lastAttemptAt: Date.now(),
      permanent: false,
      kind: "other",
    });
    return "unclear";
  }

  /** Ask the server now, or as soon as a parked pair goes on. */
  private pollSoon(rt: PairRuntime): void {
    if (isParked(rt)) rt.poller?.redeliverNext();
    else rt.poller?.triggerNow();
  }

  /**
   * Best-effort check that a file isn't still being written. Only files
   * touched in the last ~2s pay a small delay; everything else returns
   * immediately. Cheap insurance against uploading a half-written file when
   * a large copy outruns the watcher debounce (awaitWriteFinish is disabled
   * for memory reasons, so this is our stability gate).
   */
  private async isFileStable(absPath: string): Promise<boolean> {
    const p = longPath(absPath);
    const s1 = await stat(p).catch(() => null);
    if (!s1) return false;
    if (Date.now() - s1.mtimeMs > 2000) return true; // at rest already
    await new Promise((r) => setTimeout(r, 400));
    const s2 = await stat(p).catch(() => null);
    if (!s2) return false;
    return s2.size === s1.size && s2.mtimeMs === s1.mtimeMs;
  }

  // ── Disk-space guard (downloads only) ─────────────────────────────

  /**
   * Throw if the destination volume can't hold `neededBytes` plus a safety
   * margin. Downloads are the only operation that consumes local disk, so
   * this guards the download/pull paths - uploads never call it (a backup
   * FROM a nearly-full disk must still be able to upload).
   */
  private async ensureDiskSpace(localPath: string, neededBytes: number): Promise<void> {
    let freeBytes: number | null = null;
    try {
      const s = await statfs(localPath);
      freeBytes = s.bavail * s.bsize;
    } catch {
      freeBytes = null; // statfs unavailable (some network drives) - allow
    }
    if (freeBytes === null) return;
    const MARGIN = 256 * 1024 * 1024; // keep 256 MB headroom
    if (freeBytes < neededBytes + MARGIN) {
      const freeMB = Math.round(freeBytes / (1024 * 1024));
      const needMB = Math.round((neededBytes + MARGIN) / (1024 * 1024));
      throw new Error(`Low disk space: ${freeMB.toLocaleString()} MB free, need ~${needMB.toLocaleString()} MB. Free up space to continue syncing.`);
    }
  }

  // ── Download a single remote file ────────��────────────────────────

  /** A batch for one download phase, registered so stop() can flush it. */
  private openLandedBatch(rt: PairRuntime): LandedBatch {
    const batch = newLandedBatch();
    (rt.pendingLanded ??= new Set()).add(batch);
    return batch;
  }

  /** End of a phase: flush the tail and unregister the batch. */
  private async closeLandedBatch(rt: PairRuntime, batch: LandedBatch): Promise<void> {
    try {
      await this.flushLanded(rt, batch);
    } finally {
      rt.pendingLanded?.delete(batch);
    }
  }

  /**
   * Add one landing to its batch and flush the slice once it reaches
   * LANDED_FLUSH_RECORDS rows or its oldest landing is LANDED_FLUSH_MS old
   * (checked as landings arrive; stop() and the end of the phase flush the
   * rest).
   */
  private async noteLanded(rt: PairRuntime, batch: LandedBatch, dir: string, record: SyncFileRecord): Promise<void> {
    const now = Date.now();
    if (batch.records.length === 0) batch.firstAt = now;
    batch.dirs.add(dir);
    batch.records.push(record);
    if (batch.records.length >= LANDED_FLUSH_RECORDS || now - batch.firstAt >= LANDED_FLUSH_MS) {
      await this.flushLanded(rt, batch);
    }
  }

  /**
   * Make a batch of downloads durable and record them, in that order: each
   * parent directory is fsynced once (the renames become durable), THEN the
   * base rows are written in one transaction. A record written before its
   * file's name is durable could, after a power cut, describe a file that is
   * gone, and the next scan would read that as a local delete.
   */
  private async flushLanded(rt: PairRuntime, batch: LandedBatch): Promise<void> {
    // Take the slice synchronously: landings noted while this awaits go to
    // the next slice, and two concurrent flushes never write a row twice.
    const dirs = [...batch.dirs];
    const records = batch.records.splice(0);
    batch.dirs.clear();
    batch.firstAt = 0;
    for (const dir of dirs) await syncDirectory(dir);
    if (records.length === 0) return;
    this.index.transaction(() => {
      for (const record of records) {
        this.putFile(rt, record);
        this.dropError(rt, record.localPath);
      }
    });
  }

  private recordFailedDownload(rt: PairRuntime, relPath: string, reason: string): void {
    this.putError(rt, {
      filePath: relPath, error: reason,
      retryCount: (this.index.getError(rt.pair.id, relPath)?.retryCount ?? 0) + 1, lastAttemptAt: Date.now(),
      permanent: reason.includes("404") || reason.includes("not found"),
      kind: "download",
    });
  }

  /** Whether a pull pass leaves this download alone: tried often enough, and still the same version. */
  private downloadGivenUp(rt: PairRuntime, relPath: string, file: RemoteFileInfo): boolean {
    const row = this.index.getError(rt.pair.id, relPath);
    if (row?.kind !== "download" || (file.updated_at + 1) * 1000 > row.lastAttemptAt) return false; // whole seconds
    if (!row.permanent && row.retryCount >= MAX_FILE_RETRIES) this.putError(rt, { ...row, permanent: true });
    return row.permanent || row.retryCount >= MAX_FILE_RETRIES;
  }

  private async downloadRemoteFile(
    rt: PairRuntime,
    file: RemoteFileInfo,
    absPath: string,
    relPath: string,
    beforeReplace?: () => Promise<void>,
    /** Collects the landing for flushLanded() instead of syncing its
     *  directory and writing its record now. */
    landed?: LandedBatch,
    landing: DownloadLanding = "replace",
  ): Promise<void> {
    if (this.stopped) return;
    const destination = await this.prepareDownloadTarget(rt, relPath);
    absPath = destination.absPath;
    await this.transferSemaphore.acquire();
    if (this.stopped) { this.transferSemaphore.release(); return; }

    const transfer: ActiveTransfer = {
      pairId: rt.pair.id,
      filePath: relPath,
      fileName: file.name,
      direction: "download",
      bytesTotal: file.size_bytes,
      bytesTransferred: 0,
      startedAt: Date.now(),
    };
    this.activeTransfers.add(transfer);
    this.emitStatus();

    try {
      let lastProgressEmit = 0;
      await this.client.downloadFile(
        file.id,
        absPath,
        file.size_bytes,
        (bytes) => {
          transfer.bytesTransferred = bytes;
          // Throttle progress updates to avoid flooding IPC on large files
          const now = Date.now();
          if (now - lastProgressEmit > 500) {
            lastProgressEmit = now;
            this.markProgress(rt); // bytes flowing = progress (keeps watchdog quiet)
            this.emitStatus();
          }
        },
        destination.assertPathSafe,
        beforeReplace,
        landing,
      );

      // The server's source mtime becomes the file's mtime (Contract 2); the
      // fresh stat is what the record stores, so the touch is not an edit.
      const s = await applyDownloadedMtime(longPath(absPath), file.source_modified_at);

      // Mark as recently downloaded to suppress watcher re-upload
      this.markRecentDownload(absPath);

      const batch = landed ?? newLandedBatch();
      await this.noteLanded(rt, batch, dirname(absPath), {
        remoteId: file.id,
        remoteName: file.name,
        remoteFolderId: file.folder_id,
        remoteSizeBytes: file.size_bytes,
        remoteUpdatedAt: file.updated_at,
        remoteVersion: file.current_version,
        localPath: relPath,
        localSizeBytes: s.size,
        localMtimeMs: s.mtimeMs,
        localCtimeMs: s.ctimeMs,
        onDisk: true,
        syncedAt: Date.now(),
      });
      if (!landed) await this.flushLanded(rt, batch);
    } finally {
      this.activeTransfers.delete(transfer);
      this.transferSemaphore.release();
      this.emitStatus();
    }
  }

  // ── Upload a single file ──────��───────────────────────────────────

  private async uploadLocalFile(rt: PairRuntime, absPath: string, relPath: string, opts: UploadOptions = {}): Promise<void> {
    const refused = await this.sendLocalFile(rt, absPath, relPath, opts);
    // Settled only now, with the transfer over and its permit given back:
    // keeping both versions uploads a file too, and with one transfer at a
    // time it waited for ever for the permit held right here.
    if (refused) await this.settleRefusedUpload(rt, refused);
  }

  /** The transfer itself. Returns the conflict when the server's file moved on. */
  private async sendLocalFile(rt: PairRuntime, absPath: string, relPath: string, opts: UploadOptions): Promise<SyncConflict | null> {
    if (this.stopped) return null;
    await this.transferSemaphore.acquire();

    // Everything after acquire() runs inside try/finally so the permit is
    // ALWAYS released. Previously `stat()` (below) ran before the try - when it
    // threw (file deleted/renamed/permission-denied between scan and upload, a
    // routine event mid-sync) the permit leaked. After enough leaks the
    // semaphore's capacity hit zero and every upload worker blocked on
    // acquire() forever, freezing the pair at "syncing" with no more uploads.
    let transfer: ActiveTransfer | null = null;
    let pinToken: PinToken | null = null;
    try {
      if (this.stopped) return null;
      // Watcher events (chokidar reports symlinks as files) and queued
      // retries reach here without the scanner's filter. A symlink, or a
      // path through a symlinked folder, is never uploaded: following it
      // can send a file from outside the sync root.
      if (await this.crossesSymlink(rt.pair.localPath, relPath)) {
        this.log(rt.pair.id, `Skipped "${relPath}" - symbolic links are not synced`);
        return null;
      }
      // Bind every read of this upload to the file checked here, before the
      // delta probe and upload/init wait on the network (source-pin.ts,
      // bounty report 2026-12-18). A refused source fails its stat below.
      pinToken = await pinUploadSource(rt.pair.localPath, relPath, absPath);

      const fileName = relPath.split("/").pop()!;
      let s = await sourceStat(absPath);

      // The remote folder this file belongs in. An unknown parent used to
      // resolve to the PAIR ROOT, so a large file under a directory whose
      // remote folder was never created was written to the top of the sync
      // folder - the same flattening the download side was fixed for, in the
      // direction that writes to the user's cloud. Defer it instead; the next
      // scan creates the folder tree first and this file then goes where it
      // belongs. (uploadSmallFiles has always deferred; this is the path every
      // large file and every watcher `add` event takes.)
      const parent = resolveParentFolderId(relPath, {
        rootFolderId: rt.pair.remoteFolderId,
        folderIdFor: (p) => this.remoteFolderIdAt(rt, p),
      });
      if (!parent.known && opts.folderId === undefined) {
        this.waitForFolder(rt, relPath, parent.parentRelPath);
        this.log(rt.pair.id, `Waiting to upload "${relPath}" - its folder "${parent.parentRelPath}" is not on the server yet`);
        return null;
      }
      const remoteFolderId = parent.known ? parent.folderId : opts.folderId ?? null;

      const t: ActiveTransfer = {
        pairId: rt.pair.id,
        filePath: relPath,
        fileName,
        direction: "upload",
        bytesTotal: s.size,
        bytesTransferred: 0,
        startedAt: Date.now(),
      };
      transfer = t;
      this.activeTransfers.add(t);
      this.emitStatus();

      const existing = this.lookupByPath(rt, relPath);
      const existingFileId = existing?.remoteId ?? opts.existingFileId ?? null;

      // ONE decision, then it travels with whichever door the file takes.
      const sendGuard = shouldSendVersionGuard({
        conflictStrategy: rt.pair.conflictStrategy,
        reason: opts.reason ?? "sync",
      });
      // What this upload replaces. Moves to the server's new version when an
      // attempt was committed but not clean (see UploadNotCleanError).
      let target = {
        fileId: existingFileId,
        expectedVersion: expectedVersionFor({
          baseVersion: existing ? existing.record.remoteVersion : opts.expectedVersion,
          isUpdate: existingFileId !== null,
          sendGuard,
        }),
      };

      let lastUploadEmit = 0;
      let result!: { fileId: string; name: string; version?: number; updatedAt?: number; md5?: string; sourceStat?: { size: number; mtimeMs: number } };
      let delta: { fileId: string; name: string; version?: number; updatedAt?: number } | null = null;
      for (let attempt = 0; ; attempt++) {
        try {
          // Send only the changed parts when that is possible and cheaper.
          // Returns null for anything doubtful, and the proven whole-file path
          // runs instead - an optimization may cost time, never data. Inside
          // the try because it reaches the server first and can therefore be
          // the door that answers 409.
          const tried = await this.tryDeltaUpload(rt, absPath, relPath, s.size, target.fileId, remoteFolderId, target.expectedVersion, sourceMtimeSeconds(s.mtimeMs), s.mtimeMs);
          if (tried === DELTA_STOPPED) return null; // paused or stopped mid-delta
          delta = tried;
          result = delta ?? await this.client.uploadFile(
            absPath,
            rt.pair.workspaceId,
            remoteFolderId,
            rt.pair.region,
            target.fileId,
            (bytes) => {
              t.bytesTransferred = bytes;
              const now = Date.now();
              if (now - lastUploadEmit > 500) {
                lastUploadEmit = now;
                this.markProgress(rt); // bytes flowing = progress (keeps watchdog quiet)
                this.emitStatus();
              }
            },
            // Contract 1: say which version this update replaces. The server
            // answers 409 when the file moved on, and that is handled below as
            // a conflict for the planner, not as a failed upload.
            {
              expectedVersion: target.expectedVersion,
              // The parts an earlier try of this file stored are not sent
              // again (audit S5): the note of its session lives beside the
              // file, and the client checks the bytes are still the same.
              resume: this.index.getUploadSession(rt.pair.id, relPath),
              onMultipartSession: (note) => {
                this.index.putUploadSession(rt.pair.id, relPath, note, Date.now());
                // The server sweeps a session idle for a day; notes older
                // than two can only send the client to a fresh init anyway.
                this.index.pruneUploadSessions(rt.pair.id, Date.now() - 2 * 24 * 3_600_000);
              },
            },
          );
          break;
        } catch (err: any) {
          if (err instanceof UploadNotCleanError) {
            // The server committed bytes that are not the file (it changed
            // mid-stream, or the server measured another digest). Send it
            // again now, against the version the server holds, rather than
            // leaving a torn copy in the cloud until the next scan.
            if (attempt < UNCLEAN_UPLOAD_RETRIES && !this.stopped) {
              this.log(rt.pair.id, `"${relPath}" changed while it was uploading - sending it again`);
              target = {
                fileId: err.committed.fileId,
                expectedVersion: sendGuard && err.committed.version ? err.committed.version : null,
              };
              try {
                s = await stat(longPath(absPath));
              } catch (statErr: any) {
                if (statErr?.code !== "ENOENT") throw statErr;
                // The file was removed here while the server was taking a
                // copy of it. Record the copy the server holds, so the next
                // scan finds a tracked file that is gone from disk and
                // trashes the server copy, instead of an unknown server file
                // that it would download back (fuzz seed 9, 2026-12-28).
                this.putFile(rt, {
                  remoteId: err.committed.fileId,
                  remoteName: fileName,
                  remoteFolderId,
                  remoteSizeBytes: s.size,
                  remoteUpdatedAt: err.committed.updatedAt ?? Math.floor(Date.now() / 1000),
                  remoteVersion: err.committed.version ?? (existing ? existing.record.remoteVersion + 1 : 1),
                  localPath: relPath,
                  localSizeBytes: s.size,
                  localMtimeMs: s.mtimeMs,
                  onDisk: true,
                  syncedAt: Date.now(),
                });
                this.index.dropUploadSession(rt.pair.id, relPath);
                this.log(rt.pair.id, `"${relPath}" was removed here while it was uploading - the copy the server took is trashed on the next scan`);
                return null;
              }
              t.bytesTotal = s.size;
              t.bytesTransferred = 0;
              continue;
            }
            // Still moving: give up for now, but record what the server holds
            // (its version, so the next guard matches and the retry is not a
            // false conflict) with the stat from BEFORE this upload and no
            // hash, so the next scan still sees the file as changed.
            this.putFile(rt, {
              remoteId: err.committed.fileId,
              remoteName: fileName,
              remoteFolderId,
              remoteSizeBytes: s.size,
              remoteUpdatedAt: err.committed.updatedAt ?? Math.floor(Date.now() / 1000),
              remoteVersion: err.committed.version ?? (existing ? existing.record.remoteVersion + 1 : 1),
              localPath: relPath,
              localSizeBytes: s.size,
              localMtimeMs: s.mtimeMs,
              onDisk: true,
              syncedAt: Date.now(),
            });
            throw err;
          }
          if (isVersionTargetGone(err) && target.fileId && !this.stopped) {
            // The file this update named is gone from the server: another
            // device deleted it, or moved it (a two-way move is a delete and
            // a new upload) while this one edited it. The edit is kept, as
            // the planner keeps an edit the server deleted: the row that tied
            // it to that file goes, and the file is sent again now as a new
            // one - not ledgered as an error that asks the server for a
            // version of a file it no longer has, every cycle, until the user
            // presses Retry (audit F25, fuzz seed 7).
            this.log(rt.pair.id, `"${relPath}" was deleted on the server while it was edited here - keeping the edit as a new file`);
            this.dropFile(rt, target.fileId);
            this.index.dropUploadSession(rt.pair.id, relPath);
            target = { fileId: null, expectedVersion: null };
            continue;
          }
          if (isVersionConflict(err) && existing) {
            this.index.dropUploadSession(rt.pair.id, relPath);
            this.log(rt.pair.id, `"${fileName}" changed on the server since it was last synced (server version ${err.currentVersion ?? "?"}, ours ${existing.record.remoteVersion}) - treating as a conflict`);
            return {
              id: `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
              pairId: rt.pair.id,
              localPath: absPath,
              remoteName: existing.record.remoteName,
              remoteId: existing.remoteId,
              localMtimeMs: s.mtimeMs,
              remoteUpdatedAt: existing.record.remoteUpdatedAt,
              localSizeBytes: s.size,
              remoteSizeBytes: existing.record.remoteSizeBytes,
              detectedAt: Date.now(),
            };
          }
          throw err;
        }
      }

      // The upload is complete: the session note has nothing left to resume.
      this.index.dropUploadSession(rt.pair.id, relPath);

      // Record `s`, the stat from BEFORE the upload, whichever door sent the
      // bytes (the delta door has no unchanged-check of its own). If the
      // file was edited during the upload, the next scan then sees a size or
      // mtime that differs from the record and sends the edit.

      // Prefer the server's authoritative version/updated_at when returned;
      // fall back to a client estimate only if the endpoint omitted them.
      // Guessing these is a source of spurious download-update churn.
      const version = result.version ?? (existing ? existing.record.remoteVersion + 1 : 1);
      const remoteUpdatedAt = result.updatedAt ?? Math.floor(Date.now() / 1000);

      // Clean up old entry if fileId changed
      if (existingFileId && existingFileId !== result.fileId) {
        this.dropFile(rt, existingFileId);
      }

      // Hash EVERY file, regardless of size. This used to stop at 50 MB to
      // avoid re-reading a large file after uploading it - but that excluded
      // exactly the files where a hash pays for itself most: a hash is what
      // lets a 2 GB rename cost nothing and a 1 MB edit to a 2 GB file send
      // roughly 1 MB. hashFile streams, so the cost is one sequential read,
      // and a file that cannot be hashed still syncs, just without dedup.
      //
      // The hash is read AFTER the upload, so it is only kept when the file
      // still matches the pre-upload stat once hashed. A hash of an edit the
      // server never received would let the next content check call that
      // edit already synced.
      //
      // The single-PUT door hashes the bytes as it streams them and has
      // already checked them against the server's digest and the file's
      // stat, so its MD5 is used as-is when it read the file under the same
      // stat as `s`: no second read of the file.
      const streamed = result.md5 && result.sourceStat
        && result.sourceStat.size === s.size && result.sourceStat.mtimeMs === s.mtimeMs
        ? result.md5
        : undefined;
      //
      // A file the block list applies to (8-64 MB) used to be read a third
      // time for its chunks: the hash pass takes them off the same read
      // now (F4), unless the budget defers background work, when chunking
      // waits in the block queue as before.
      const chunkHere = !streamed && !delta && blockTrackingApplies(s.size) && !this.budget.deferBackgroundWork;
      const hashed = streamed
        ? { md5: streamed, chunks: null }
        : chunkHere
          ? await hashAndChunkFile(longPath(absPath)).catch(() => undefined)
          : await hashFile(longPath(absPath)).then((md5) => ({ md5, chunks: null }), () => undefined);
      const rawHash = hashed?.md5;
      const hashedStat = rawHash && !streamed ? await stat(longPath(absPath)).catch(() => null) : null;
      const unchangedSinceSent = !!hashedStat && hashedStat.size === s.size && hashedStat.mtimeMs === s.mtimeMs;
      const fileHash = streamed ?? (unchangedSinceSent ? rawHash : undefined);
      const blocks = unchangedSinceSent && hashed?.chunks ? hashed.chunks : null;

      // One commit without an fsync (F7): the server holds the bytes, so a
      // row this loses to a power cut is re-derived by the next scan.
      this.index.redoableTransaction(() => {
        this.putFile(rt, {
          remoteId: result.fileId,
          remoteName: result.name,
          remoteFolderId: remoteFolderId,
          remoteSizeBytes: s.size,
          remoteUpdatedAt,
          remoteVersion: version,
          localPath: relPath,
          localSizeBytes: s.size,
          localMtimeMs: s.mtimeMs,
          localCtimeMs: s.ctimeMs,
          onDisk: true,
          syncedAt: Date.now(),
          contentHash: fileHash,
        });
        this.dropError(rt, relPath);
        if (blocks) this.index.setBlocks(rt.pair.id, result.fileId, blocks.map((c, idx) => ({ idx, offset: c.offset, size: c.size, hash: c.hash })));
      });

      // Record the chunk list so the NEXT edit to this file can send only the
      // parts that changed. Deliberately after the upload has landed and
      // deliberately swallowed: chunking is an optimization for later, and a
      // failure here must never fail a transfer that already succeeded.
      // Skipped when the delta door just stored the list it proved, and when
      // the hash pass above recorded it.
      if (!delta && !blocks) this.scheduleRecordBlocks(rt, result.fileId, absPath, { size: s.size, mtimeMs: s.mtimeMs });

      // Collect file ID for batched sync-flag call (done at end of scan, not per-file).
      // For individual watcher events, set the flag inline.
      if (rt.totalFilesInBatch > 0) {
        this.pendingSyncFlagIds.push(result.fileId);
      } else if (!this.stopped) {
        this.client.setFileSyncFlag(result.fileId, true).catch(() => {});
      }

      return null;
    } finally {
      unpinSource(pinToken);
      if (transfer) this.activeTransfers.delete(transfer);
      this.transferSemaphore.release();
      this.emitStatus();
    }
  }

  /**
   * Flush accumulated sync-flag IDs in one batched burst.
   * Called at the end of scan/reconcile instead of after every file upload.
   */
  private async flushSyncFlags(): Promise<void> {
    if (this.pendingSyncFlagIds.length === 0 || this.stopped) return;
    const ids = this.pendingSyncFlagIds.splice(0);
    console.log(`[sync] Setting sync flag on ${ids.length} files`);
    try {
      await this.client.batchSetFileSyncFlags(ids, true);
    } catch (err: any) {
      if (err.message !== "SESSION_EXPIRED") {
        console.error("[sync] Batch sync-flag failed:", err.message);
      }
    }
  }

  // ── Ensure remote folder exists ───────────────────────────────────

  /**
   * ensureRemoteFolder for a run with more to do. A folder the server does not
   * take (its name is too long, the one above it is locked) costs that folder
   * only: the reason stands there and at the files that wait for it, what is
   * below it is not asked for in this run, and the answer is false.
   */
  private async makeRemoteFolder(rt: PairRuntime, relPath: string): Promise<boolean> {
    const refused = (rt.refusedFolders ??= new Set());
    const parts = relPath.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const path = parts.slice(0, i).join("/");
      if (this.index.getFolder(rt.pair.id, path)) continue;
      const row = this.index.getError(rt.pair.id, path);
      if (refused.has(path) || (row?.permanent && row.error.startsWith(FOLDER_REFUSED))) return false;
      try {
        await this.ensureRemoteFolder(rt, path);
      } catch (err) {
        if (!isFolderRefusal(err)) throw err;
        refused.add(path);
        this.recordFolderFailure(rt, path, err);
        return false;
      }
    }
    this.dropError(rt, relPath);
    return true;
  }

  private recordFolderFailure(rt: PairRuntime, relPath: string, err: any): void {
    // A lock above the folder is answered with a bare code.
    const reason = err?.message === "folder_locked" ? "the folder it belongs in is locked on dosya.dev" : err?.message ?? String(err);
    const existing = this.index.getError(rt.pair.id, relPath);
    const error = FOLDER_REFUSED + reason;
    this.putError(rt, {
      filePath: relPath, error,
      retryCount: (existing?.retryCount ?? 0) + 1, lastAttemptAt: Date.now(),
      // A name the server does not take: only another name, or the user's retry, asks again.
      permanent: err instanceof RemoteRefusedError && err.status === 400,
      kind: "upload",
    });
    if (existing?.error !== error) this.log(rt.pair.id, `Could not create the folder "${relPath}" on the server - ${reason}`);
  }

  /** What the server said when it did not take this folder or one above it. */
  private folderRefusal(rt: PairRuntime, relPath: string): string | null {
    for (let p = relPath; p; p = p.slice(0, Math.max(0, p.lastIndexOf("/")))) {
      const error = this.index.getError(rt.pair.id, p)?.error;
      if (error?.startsWith(FOLDER_REFUSED)) return error.slice(FOLDER_REFUSED.length);
    }
    return null;
  }

  /**
   * A file waits for its folder, and says why when the server did not take it.
   * Waiting is no attempt: counted as one, the file was given up on after a
   * few scans and stayed here when the folder was taken after all.
   */
  private waitForFolder(rt: PairRuntime, relPath: string, parentRelPath: string): void {
    const reason = this.folderRefusal(rt, parentRelPath);
    this.putError(rt, {
      ...missingParentError(relPath, parentRelPath, Date.now()),
      ...(reason ? { error: `Parent folder "${parentRelPath}" was not created on the server: ${reason}` } : {}),
      retryCount: 0,
    });
  }

  /** Whether a file is left alone until the user retries it: refused for good, or failed too often. */
  private uploadGivenUp(rt: PairRuntime, relPath: string): boolean {
    const err = this.index.getError(rt.pair.id, relPath);
    if (!err || err.kind === "missing-parent") return false; // an older version counted the waiting
    if (!err.permanent && err.retryCount >= MAX_FILE_RETRIES) this.putError(rt, { ...err, permanent: true });
    return err.permanent || err.retryCount >= MAX_FILE_RETRIES;
  }

  /**
   * A folder the server did not take is most often renamed, as its message
   * asks for. The rows of the old name go then, instead of a week later.
   */
  private async forgetGoneFolders(rt: PairRuntime): Promise<void> {
    if (this.index.countErrors(rt.pair.id) === 0) return;
    const rows = [...this.index.iterErrors(rt.pair.id)];
    for (const { filePath: folder } of rows.filter((e) => e.error.startsWith(FOLDER_REFUSED))) {
      if (!(await this.provenAbsent(rt, folder))) continue;
      for (const e of rows) {
        if (e.filePath === folder || (e.kind === "missing-parent" && e.filePath.startsWith(`${folder}/`))) this.dropError(rt, e.filePath);
      }
    }
  }

  private async ensureRemoteFolder(rt: PairRuntime, relPath: string): Promise<string> {
    if (this.index.getFolder(rt.pair.id, relPath)) {
      return this.index.getFolder(rt.pair.id, relPath)!.remoteId;
    }

    const parts = relPath.split("/");
    let parentRemoteId = rt.pair.remoteFolderId;

    for (let i = 0; i < parts.length; i++) {
      const partialPath = parts.slice(0, i + 1).join("/");

      const known = this.index.getFolder(rt.pair.id, partialPath);
      if (known) {
        parentRemoteId = known.remoteId;
        continue;
      }

      const folderId = await this.client.createFolder(
        rt.pair.workspaceId,
        parts[i],
        parentRemoteId,
      );

      this.putFolder(rt, {
        remoteId: folderId,
        remoteName: parts[i],
        remoteParentId: parentRemoteId,
        localPath: partialPath,
        syncedAt: Date.now(),
      });

      try {
        await this.client.setFolderSyncFlag(folderId, true);
      } catch (e: any) {
        console.error(`[sync] Failed to set folder sync flag: ${e.message}`);
      }

      parentRemoteId = folderId;
      console.log(`[sync] Created remote folder: ${partialPath} → ${folderId}`);
    }

    return parentRemoteId!;
  }

  // ── Public API ────────────────────────────────────────────────────

  async getConfig(): Promise<SyncConfig> {
    if (!this.config) this.config = await loadConfig();
    return this.config;
  }

  async saveGlobalConfig(updates: Partial<SyncConfig>): Promise<void> {
    return this.withConfigLock(() => this.saveGlobalConfigLocked(updates));
  }

  private async saveGlobalConfigLocked(updates: Partial<SyncConfig>): Promise<void> {
    // Reload fresh inside the lock - like addPair/updatePair/removePair - so a
    // racing pair mutation (each does this.config = await loadConfig()) can't
    // silently revert the global setting we're about to change.
    this.config = await loadConfig();
    // Update concurrency limit if changed
    Object.assign(this.config, updates);
    // Update concurrency limit if changed, still under the budget's ceiling.
    if (typeof updates.maxConcurrentTransfers === "number" && updates.maxConcurrentTransfers > 0) {
      this.transferSemaphore.updateMax(this.transferLimit());
    }
    // Apply bandwidth caps live (0 = unlimited).
    if (updates.maxUploadBytesPerSec !== undefined || updates.maxDownloadBytesPerSec !== undefined) {
      this.client.setBandwidthLimits(this.config.maxUploadBytesPerSec || 0, this.config.maxDownloadBytesPerSec || 0);
    }
    await saveConfig(this.config);
  }

  getStatus(): SyncStatus {
    const pairs: SyncPairRuntimeStatus[] = [];
    for (const [, rt] of this.runtimes) {
      // The error ledger is exported here (Contract 9) instead of staying a
      // private retry counter. Two cheap indexed queries per pair per tick;
      // the list is capped, the count is exact.
      let fileErrors: SyncPairRuntimeStatus["fileErrors"] = [];
      let fileErrorCount = 0;
      let queuedOps = 0;
      try {
        fileErrorCount = this.index.countErrors(rt.pair.id);
        if (fileErrorCount > 0) fileErrors = toFileErrorStatus(this.index.listErrors(rt.pair.id, FILE_ERROR_LIST_CAP));
        if (rt.syncing) {
          queuedOps = this.opCounts.get(rt.pair.id, () =>
            this.index.countOpsByState(rt.pair.id, "pending") +
            this.index.countOpsByState(rt.pair.id, "running"));
        }
      } catch (err: any) {
        // A status read must never throw - the tray builds its menu from it.
        console.error("[sync] status: could not read the error ledger:", err?.message ?? err);
      }
      pairs.push({
        pairId: rt.pair.id,
        workspaceId: rt.pair.workspaceId,
        workspaceName: rt.pair.workspaceName,
        remoteFolderName: rt.pair.remoteFolderName,
        localPath: rt.pair.localPath,
        syncMode: rt.pair.syncMode || "push-safe",
        allowSensitive: rt.pair.allowSensitive === true,
        status: rt.status,
        lastSyncedAt: rt.state.lastFullSyncAt || null,
        errorMessage: rt.errorMessage,
        fileErrors,
        fileErrorCount,
        pendingDeletion: this.pendingDeletionStatus(rt),
        filesInQueue: pendingFileCount({
          queuedOps,
          totalFilesInBatch: rt.totalFilesInBatch,
          completedFilesInBatch: rt.completedFilesInBatch,
        }),
        totalFilesInBatch: rt.totalFilesInBatch,
        completedFilesInBatch: rt.completedFilesInBatch,
        totalBytesInBatch: rt.totalBytesInBatch,
        completedBytesInBatch: rt.completedBytesInBatch,
        batchStartedAt: rt.batchStartedAt,
        syncStartedAt: rt.syncStartedAt,
        phase: rt.phase,
        scannedFiles: rt.scannedFiles,
        scannedFolders: rt.scannedFolders,
        statusText: rt.statusText,
        notices: [...rt.notices.values()],
      });
    }
    return assembleSyncStatus({
      // Merge in configured pairs that have no runtime (engine not started,
      // pausedGlobally, or a startPair failure) so the UI can never disagree
      // with the duplicate-folder check, which reads the same config.
      pairs: mergeStatusPairs(pairs, this.config?.pairs ?? [], this.config?.pausedGlobally ?? false),
      globalPaused: this.config?.pausedGlobally ?? false,
      activeTransfers: [...this.activeTransfers],
      unresolvedConflictCount: this.conflicts.size,
      conflictCountByPair: countConflictsByPair(this.conflicts.list()),
      recentLogs: this.logs.slice(-50),
      maintenance: this.maintenance,
    });
  }

  /** The user-facing view of a held deletion, or null when nothing is held. */
  private pendingDeletionStatus(rt: PairRuntime): PendingDeletionStatus | null {
    const held = rt.pendingDeletion;
    if (!held) return null;
    return {
      count: held.count,
      direction: held.direction,
      sample: held.sample.slice(0, 5).map((f) => f.localPath),
      heldAt: held.heldAt,
    };
  }

  // ── Held local deletions (needs-confirmation) ──────────────────────

  /**
   * Park a large local deletion instead of mirroring it to the cloud. The
   * watcher is stopped so nothing else acts on the vanished tree; the pair
   * reports "needs-confirmation" with the count, and the Sync page asks.
   */
  private async holdPendingDeletion(
    rt: PairRuntime,
    held: { files: { remoteId: string; localPath: string }[]; folders: string[] },
    _events?: LocalDeletionEvent[],
    direction: DeletionDirection = "local",
  ): Promise<void> {
    // Exactly one hold can be open at a time: the watcher is stopped below and
    // handleLocalChanges returns early while the pair is needs-confirmation,
    // so no second batch can arrive to merge with this one.
    // The exact set goes to the index (in batches), not memory: confirm
    // deletes from it and nothing else.
    this.index.replaceHeldDeletions(rt.pair.id, held.files, held.folders);
    rt.pendingDeletion = this.heldFrom(held.files.length, held.files.slice(0, HELD_SAMPLE_MAX), direction);
    rt.status = "needs-confirmation";
    rt.errorMessage = null;
    await rt.watcher?.stop();
    const n = rt.pendingDeletion.count;
    const files = `${n.toLocaleString()} file${n === 1 ? "" : "s"}`;
    if (direction === "remote") {
      this.log(rt.pair.id, `Paused: ${files} ${n === 1 ? "was" : "were"} deleted in the cloud. Waiting for you to decide whether to delete them from this computer too.`);
      console.warn(`[sync] Holding ${n} server-side deletion(s) for pair ${rt.pair.id} - over the mass-deletion threshold`);
    } else {
      this.log(rt.pair.id, `Paused: ${files} disappeared locally. Waiting for you to decide whether to delete them from the cloud too.`);
      console.warn(`[sync] Holding ${n} local deletion(s) for pair ${rt.pair.id} - over the mass-deletion threshold`);
    }
    this.emitStatus();
  }

  private heldFrom(count: number, sample: { remoteId: string; localPath: string }[], direction: DeletionDirection): PendingDeletion {
    return {
      count,
      direction,
      sample: sample.map((f) => ({ remoteId: f.remoteId, localPath: f.localPath })),
      heldAt: Date.now(),
    };
  }

  /** Held rows read, stat'ed and deleted per round at confirm. */
  private heldConfirmPage = 1000;

  /**
   * "Delete them from the cloud too": apply the held deletion, then carry on.
   *
   * What is deleted is exactly the set the user was asked about (the
   * held_deletions rows), minus every row that is no longer tracked at the
   * same path, was never on this computer, or is back on disk. The set can
   * only shrink, so there is nothing to ask again: the still-missing subset
   * is deleted and the log says how many were kept. Paged, so a hold of a
   * million files never sits in memory, and each page re-checks the root.
   */
  async confirmPendingDeletion(pairId: string): Promise<void> {
    const rt = this.runtimes.get(pairId);
    if (!rt) return;
    const held = rt.pendingDeletion;
    if (!held) return;
    const rootProblem = await syncRootProblem(rt.pair.localPath);
    if (rootProblem) {
      this.log(pairId, "The sync folder cannot be read right now, so nothing was deleted from the cloud. Reconnect it, then decide again.");
      this.emitStatus();
      return;
    }
    if (rt.pendingDeletion !== held) return; // decided elsewhere meanwhile
    rt.pendingDeletion = null;
    if (rt.status !== "paused") rt.status = "syncing"; // the answer does not end a pause
    rt.syncing = true; // keeps the rescan timer and poller out until this settles
    if (held.direction === "remote") {
      await this.applyHeldRemoteDeletion(rt, held);
      return;
    }
    rt.statusText = `Deleting ${held.count.toLocaleString()} files from the cloud...`;
    this.emitStatus();
    const errorAt = this.errorLookup(rt);
    const isAbsent = async (rel: string) => (await this.provenAbsent(rt, rel)) && !(await this.isInIcloud(rt, rel));
    let asked = 0;
    let deleted = 0;
    let kept = 0;
    let after = 0;
    try {
      for (;;) {
        const page = this.index.listHeldDeletions(pairId, after, this.heldConfirmPage);
        if (page.length === 0) break;
        after = page[page.length - 1].rowid;
        // The folder can go away mid-way (an unplugged drive): stop before
        // its absence reads as more deletions.
        const midProblem = await syncRootProblem(rt.pair.localPath);
        if (midProblem) throw new SyncRootUnavailableError(midProblem);
        const files = page.filter((r) => r.kind === "file");
        const toDelete = await heldStillMissing(
          files,
          (id) => {
            const row = this.index.getFileById(pairId, id);
            return row ? { pathKey: indexPathKey(row.localPath), localMtimeMs: row.localMtimeMs, onDisk: row.onDisk } : undefined;
          },
          errorAt,
          isAbsent,
        );
        kept += files.length - toDelete.length;
        if (toDelete.length > 0) {
          const refs = toDelete.map((h) => ({ remoteId: h.remoteId, localPath: h.relPath }));
          const result = await this.client.deleteFilesBatch(rt.pair.workspaceId, refs.map((f) => f.remoteId));
          this.reconcileBatchDelete(rt, refs, result);
          asked += refs.length;
          deleted += result.deleted + (result.alreadyGoneIds?.length ?? 0);
        }
        for (const r of page) {
          if (r.kind === "folder" && (await isAbsent(r.relPath))) this.dropFolder(rt, r.relPath);
        }
        // Dealt with: a retry after a failure later on asks only about the rest.
        this.index.deleteHeldDeletions(pairId, page.map((r) => r.rowid));
      }
    } catch (err: any) {
      // Rows not yet dealt with stay held, and the question is asked again
      // about them once the cause (session, rate limit, network) clears.
      const left = this.index.countHeldDeletions(pairId);
      rt.statusText = "";
      rt.syncing = false;
      if ((rt.status as SyncPairStatus) !== "paused") rt.status = "needs-confirmation";
      rt.pendingDeletion = left === held.count ? held : this.heldFrom(left, held.sample, held.direction);
      if (asked > 0) this.log(pairId, `Deleted ${deleted.toLocaleString()} file${deleted === 1 ? "" : "s"} from the cloud before stopping.`);
      if (err instanceof SyncRootUnavailableError) {
        this.log(pairId, "The sync folder cannot be read right now, so nothing more was deleted from the cloud. Reconnect it, then decide again.");
        this.emitStatus();
        return;
      }
      if (err?.message === "SESSION_EXPIRED") {
        this.log(pairId, "Could not delete from the cloud: session expired. Sign in again, then retry.");
      } else if (isRateLimitError(err)) {
        this.log(pairId, "Could not delete from the cloud: rate limit reached. Try again in a minute.");
      } else {
        this.log(pairId, `Could not delete from the cloud: ${err?.message ?? err}`);
      }
      this.emitStatus();
      throw err;
    }
    this.index.clearHeldDeletions(pairId);
    rt.statusText = "";
    if (asked === 0) {
      this.log(pairId, "Nothing to delete from the cloud any more: the files are back. Checking the folder again.");
    } else {
      // The server's count, not the number asked for: ids it skipped (already
      // trashed, or not this member's to delete) are still in the cloud, and
      // their rows stay so the rescan that follows sees them as tracked.
      this.log(pairId, deleted === asked
        ? `Deleted ${asked.toLocaleString()} file${asked === 1 ? "" : "s"} from the cloud (removed locally)`
        : `Deleted ${deleted.toLocaleString()} of ${asked.toLocaleString()} files from the cloud (removed locally); the rest were already gone or not yours to delete`);
      if (kept > 0) {
        this.log(pairId, `Kept ${kept.toLocaleString()} of the ${held.count.toLocaleString()} cloud cop${held.count === 1 ? "y" : "ies"} you were asked about: they are back on this computer, moved, or were never downloaded here.`);
      }
    }
    this.resumeAfterDecision(rt);
  }

  /**
   * "Delete from this computer too": the server-side half of the question
   * (audit S3b). Of exactly the files the user was asked about, the ones
   * removed now are those still tracked under the same id at the same path,
   * still gone from the server, and unchanged here since they were synced.
   * A file edited meanwhile, back on the server, unreadable, or that cannot
   * be removed is kept, and the rescan that follows plans it afresh (an edit
   * goes up as a new file, as case 4 of the planner always did). The set can
   * only shrink: a confirm never removes a file it did not name. A protected
   * file whose folder was renamed on another computer moves along to the new
   * folder instead of being removed, exactly as the executor's delete-local
   * does (renamedElsewhere): the vault keeps its plugins.
   *
   * These removals are not written to the cumulative valve's ledger: the
   * ledger catches unattended drift across cycles, and this batch is the
   * user's explicit answer.
   */
  private async applyHeldRemoteDeletion(rt: PairRuntime, held: PendingDeletion): Promise<void> {
    const pairId = rt.pair.id;
    rt.statusText = `Removing ${held.count.toLocaleString()} files from this computer...`;
    this.emitStatus();
    const listing = rt.poller?.remoteStore();
    let removed = 0;
    let kept = 0;
    let after = 0;
    const moves: MoveLocal[] = [];
    let arrivedHere: { files: Arrivals | null } | undefined;
    try {
      for (;;) {
        const page = this.index.listHeldDeletions(pairId, after, this.heldConfirmPage);
        if (page.length === 0) break;
        after = page[page.length - 1].rowid;
        // The folder can go away mid-way (an unplugged drive): stop before
        // anything else is judged against a folder that is not there.
        const midProblem = await syncRootProblem(rt.pair.localPath);
        if (midProblem) throw new SyncRootUnavailableError(midProblem);
        for (const r of page) {
          if (r.kind !== "file") continue;
          const row = this.index.getFileById(pairId, r.remoteId);
          if (!row || indexPathKey(row.localPath) !== r.pathKey) { kept++; continue; } // moved or gone since
          if (listing?.hasFile(r.remoteId)) { kept++; continue; } // back on the server meanwhile
          const absPath = join(rt.pair.localPath, row.localPath);
          try {
            const renamed = await this.renamedElsewhere(rt, { type: "delete-local", localPath: absPath, record: row }, () => (arrivedHere ??= { files: this.arrivals(rt) }).files);
            if (renamed) { moves.push(renamed); continue; }
          } catch (error) {
            this.recordLocalDeletionFailure(rt, row.localPath, error);
            kept++;
            continue;
          }
          const check = await this.checkBeforeLocalDelete(rt, row);
          if (check === "unsafe" || check === "unreadable") { kept++; continue; } // ledgered / not absent
          if (check === "changed") {
            this.log(pairId, `Kept "${row.localPath}" - it changed here after the server deleted it, so it was not removed`);
            kept++;
            continue;
          }
          try {
            if (check === "unchanged") await this.removeLocalFile(rt, absPath);
            this.dropFile(rt, row.remoteId);
            this.dropError(rt, row.localPath);
            removed++;
          } catch (error) {
            this.recordLocalDeletionFailure(rt, row.localPath, error);
            kept++;
          }
        }
        // Dealt with: a retry after a failure later on asks only about the rest.
        this.index.deleteHeldDeletions(pairId, page.map((r) => r.rowid));
      }
      // The protected files that follow their renamed folder, moved the way
      // the executor moves them.
      if (moves.length > 0) await this.executeActions(rt, moves);
    } catch (err: any) {
      const left = this.index.countHeldDeletions(pairId);
      rt.statusText = "";
      rt.syncing = false;
      if ((rt.status as SyncPairStatus) !== "paused") rt.status = "needs-confirmation";
      rt.pendingDeletion = left === held.count ? held : this.heldFrom(left, held.sample, held.direction);
      if (removed > 0) this.log(pairId, `Removed ${removed.toLocaleString()} file${removed === 1 ? "" : "s"} from this computer before stopping.`);
      if (err instanceof SyncRootUnavailableError) {
        this.log(pairId, "The sync folder cannot be read right now, so nothing more was removed from this computer. Reconnect it, then decide again.");
        this.emitStatus();
        return;
      }
      this.log(pairId, `Could not remove the files from this computer: ${err?.message ?? err}`);
      this.emitStatus();
      throw err;
    }
    this.index.clearHeldDeletions(pairId);
    rt.statusText = "";
    if (removed === 0 && moves.length === 0) {
      this.log(pairId, "Nothing to remove from this computer any more: the files are back on the server, or changed here. Checking the folder again.");
    } else {
      if (removed > 0) this.log(pairId, `Removed ${removed.toLocaleString()} file${removed === 1 ? "" : "s"} from this computer (deleted in the cloud)`);
      if (moves.length > 0) this.log(pairId, `Moved ${moves.length.toLocaleString()} protected file${moves.length === 1 ? "" : "s"} along with ${moves.length === 1 ? "its" : "their"} renamed folder instead of removing ${moves.length === 1 ? "it" : "them"}`);
      if (kept > 0) {
        this.log(pairId, `Kept ${kept.toLocaleString()} of the ${held.count.toLocaleString()} file${held.count === 1 ? "" : "s"} you were asked about: they changed here, are back on the server, or could not be removed.`);
      }
    }
    this.resumeAfterDecision(rt);
  }

  /** "Keep the cloud copies" (or, for a server-side deletion, "keep my
   *  copies"): forget the held deletion and rescan instead. */
  async dismissPendingDeletion(pairId: string): Promise<void> {
    const rt = this.runtimes.get(pairId);
    if (!rt) return;
    if (!rt.pendingDeletion) return;
    const n = rt.pendingDeletion.count;
    const direction = rt.pendingDeletion.direction;
    rt.pendingDeletion = null;
    // Two-way mirrors both ways: "keep the cloud copies" means they come
    // back to this disk, and "keep my copies" (a server-side deletion, S3b)
    // means they go up again. With their rows left in place the rescan would
    // derive the same deletion and ask the same question again; without the
    // rows the files are new on one side and are copied to the other. A push
    // pair never deletes from a scan, so its rows stay as before.
    if (rt.pair.syncMode === "two-way") {
      let after = 0;
      for (;;) {
        const page = this.index.listHeldDeletions(pairId, after, this.heldConfirmPage);
        if (page.length === 0) break;
        after = page[page.length - 1].rowid;
        for (const r of page) if (r.kind === "file") this.dropFile(rt, r.remoteId);
      }
    }
    this.index.clearHeldDeletions(pairId);
    // The buffered adds/edits are covered by the full rescan below.
    rt.queuedEvents.clear();
    rt.queuedOverflow = false;
    rt.queuedSync = false;
    if (direction === "remote") this.log(pairId, `Kept ${n.toLocaleString()} file${n === 1 ? "" : "s"} on this computer - the deletion in the cloud was not mirrored; they are uploaded again`);
    else this.log(pairId, `Kept ${n.toLocaleString()} cloud cop${n === 1 ? "y" : "ies"} - the local deletion was not mirrored`);
    this.resumeAfterDecision(rt);
  }

  /**
   * Back to work after confirm/dismiss: watcher on, then a FULL rescan on
   * both paths.
   *
   * Always a rescan, never a replay of buffered events: holding the pair
   * stopped the watcher, and LocalWatcher.stop() clears its own debounced
   * queue, so whatever was in flight at that moment is gone on both paths. A
   * rescan re-derives all of it from what is actually on disk - which is also
   * the only honest source after the user has just told us the disk changed
   * in a way we did not expect.
   */
  private resumeAfterDecision(rt: PairRuntime): void {
    rt.syncing = false;
    rt.queuedEvents.clear();
    rt.queuedOverflow = false;
    rt.queuedSync = false;
    // The tree changed under us; a remote-only fast pass would miss it.
    rt.lastFullLocalScanAt = 0;
    if (rt.status === "paused") {
      this.emitStatus();
      return; // the resume scans
    }
    rt.status = "idle";
    this.ensureLive(rt);
    this.emitStatus();
    this.lookAtEverything(rt);
  }

  // ── File error ledger (Sync page "N files not synced" actions) ─────

  /**
   * Put every failed file for a pair back on the retry ladder - permanent
   * ones included, which is the point: "permanent" only ever meant "stop
   * retrying on your own", and the user asking IS the new information. Then
   * run a sync so the retry happens now rather than at the next poll.
   */
  async retryFileErrors(pairId: string): Promise<void> {
    const reset = this.index.resetErrorsForRetry(pairId);
    const rt = this.runtimes.get(pairId);
    if (reset > 0) this.log(pairId, `Retrying ${reset.toLocaleString()} file${reset === 1 ? "" : "s"} that failed to sync`);
    this.emitStatus();
    // A store-backed two-way pair re-plans every ledgered path in its next
    // incremental cycle, so a retry needs no walk of the whole tree.
    if (rt && rt.pair.syncMode === "two-way" && rt.poller?.isStoreBacked()) {
      this.pollSoon(rt);
      return;
    }
    // Fixing access/connectivity need not produce a watcher event, so nothing
    // short of a look at everything finds the failed files again.
    this.syncNow(pairId);
  }

  /**
   * Drop the pair's error ledger. A cleared file is not skipped any more, so
   * the next scan attempts it again from a fresh count - "Clear" is a
   * dismissal of the list, not a promise never to touch those files.
   */
  async clearFileErrors(pairId: string): Promise<void> {
    const cleared = this.index.clearErrors(pairId);
    if (cleared > 0) this.log(pairId, `Cleared ${cleared.toLocaleString()} sync error${cleared === 1 ? "" : "s"}`);
    this.emitStatus();
  }

  async addPair(pair: SyncPair): Promise<void> {
    return this.withConfigLock(() => this.addPairLocked(pair));
  }

  private async addPairLocked(pair: SyncPair): Promise<void> {
    // Sync only works while logged in - refuse before persisting anything.
    // (If a session exists but the engine hasn't started yet - the delayed
    // boot start - the pair is saved and picked up when start() runs.)
    if (!(await this.client.hasSession())) {
      throw new Error("You must be logged in to add a sync folder.");
    }
    this.config = await loadConfig();

    // Refuse system trees as sync roots. The ignore rules deliberately don't
    // match system NAMES anymore (2026-08 rework), so this root-level check is
    // the only thing standing between a user and syncing /usr (the 2026-08-20
    // stress test: ~500K root-owned files, EACCES churn, OOM).
    const forbidden = forbiddenSyncRootReason(resolve(pair.localPath), process.platform, homedir(), tmpdir());
    if (forbidden) throw new Error(forbidden);

    this.assertNoOverlap(pair.localPath, null);

    this.config.pairs.push(pair);
    await saveConfig(this.config);

    if (pair.remoteFolderId) {
      try {
        await this.client.setFolderSyncFlag(pair.remoteFolderId, true);
      } catch (e: any) {
        console.error("[sync] Failed to set sync flag on add:", e.message);
      }
    }

    // A pause of everything goes for a new folder, too. It is listed as paused
    // and starts with the others on resume.
    if (pair.enabled && !this.config.pausedGlobally) {
      console.log("[sync] Starting pair:", pair.id, pair.localPath);
      await this.startPair(pair);
    }
    this.emitStatus();
  }

  /**
   * Prevent overlapping sync pairs - two pairs watching the same or nested
   * local paths would race on watcher events and double-upload. Compare on
   * normalized keys: on macOS/Windows "/Users/x/Docs" and "/users/x/docs"
   * are the SAME folder, and a case-sensitive compare would let the very
   * overlap this guard exists to prevent slip through. `exceptPairId` is the
   * pair being moved, which may of course overlap its own old path.
   */
  private assertNoOverlap(localPath: string, exceptPairId: string | null): void {
    const newKey = absKey(resolve(localPath));
    for (const existing of this.config?.pairs ?? []) {
      if (existing.id === exceptPairId) continue;
      const existingKey = absKey(resolve(existing.localPath));
      const isSame = newKey === existingKey;
      const isInside = newKey.startsWith(existingKey + sep);
      const contains = existingKey.startsWith(newKey + sep);
      if (isSame || isInside || contains) {
        // Name the conflicting LOCAL path - that's what the user has to act on.
        const relation = isSame ? "is already being synced"
          : isInside ? "is inside a folder that's already synced"
          : "contains a folder that's already synced";
        throw new Error(
          `This folder ${relation}: "${existing.localPath}" → "${existing.remoteFolderName}". ` +
          `Remove that sync folder first, or choose a different one.`,
        );
      }
    }
  }

  async removePair(pairId: string): Promise<void> {
    return this.withConfigLock(() => this.removePairLocked(pairId));
  }

  private async removePairLocked(pairId: string): Promise<void> {
    this.config = await loadConfig();
    // The folder's sync flag stays on: it is not this computer's own, and
    // every other one that syncs the folder stops when it is off.
    await this.stopPair(pairId);
    this.config.pairs = this.config.pairs.filter(p => p.id !== pairId);
    await saveConfig(this.config);
    await deletePairState(pairId);
    // Remove any conflicts for this pair
    this.conflicts.removePair(pairId);
    this.emitStatus();
  }

  async updatePair(pairId: string, updates: Partial<SyncPair>): Promise<void> {
    return this.withConfigLock(() => this.updatePairLocked(pairId, updates));
  }

  private async updatePairLocked(pairId: string, updates: Partial<SyncPair>): Promise<void> {
    this.config = await loadConfig();
    const idx = this.config.pairs.findIndex(p => p.id === pairId);
    if (idx === -1) throw new Error("Pair not found");
    const previous = this.config.pairs[idx];
    const moved = updates.localPath !== undefined
      && absKey(resolve(updates.localPath)) !== absKey(resolve(previous.localPath));
    if (updates.localPath !== undefined) {
      const forbidden = forbiddenSyncRootReason(resolve(updates.localPath), process.platform, homedir(), tmpdir());
      if (forbidden) throw new Error(forbidden);
      // The same guard addPair runs: a moved pair must not land on, inside,
      // or around another pair's folder.
      this.assertNoOverlap(updates.localPath, pairId);
    }
    this.config.pairs[idx] = { ...previous, ...updates };
    await saveConfig(this.config);
    await this.stopPair(pairId);
    if (moved) this.resetPairHistory(pairId);
    if (this.config.pairs[idx].enabled && !this.config.pausedGlobally) {
      await this.startPair(this.config.pairs[idx]);
    }
    this.emitStatus();
  }

  /**
   * A pair whose local folder changed: its history describes a different
   * folder. Kept, it would read every file the old folder had and the new
   * one lacks as a local deletion (delete-remote), and every same-path file
   * with different content as an edit to upload or a remote change to
   * download over. So the index is cleared and the next sync is a first
   * sync, run as keep-both until it completes (see firstSyncKeepBoth), so
   * a path both sides hold with different bytes becomes two files, never an
   * overwrite. The root-folder marker survives: the remote folder is the
   * same one.
   */
  private resetPairHistory(pairId: string): void {
    const meta = this.index.getPairMeta(pairId);
    this.index.transaction(() => {
      this.index.deletePair(pairId);
      this.index.deleteMeta(ProtectedFolders.key(pairId));
      const rt = this.runtimes.get(pairId);
      if (rt) rt.protectedFolders = undefined;
      this.index.setPairMeta(pairId, { rootFolderCreated: meta.rootFolderCreated });
      this.index.setMeta(`${KEEP_BOTH_UNTIL_SYNCED}${pairId}`, "1");
    });
    this.conflicts.removePair(pairId);
    this.backpressures.delete(pairId);
    this.log(pairId, "The sync folder moved - starting a fresh first sync (files that differ are kept as two copies)");
  }

  private endFirstSyncKeepBoth(rt: PairRuntime): void {
    const key = `${KEEP_BOTH_UNTIL_SYNCED}${rt.pair.id}`;
    if (this.index.getMeta(key) !== "1") return;
    this.index.deleteMeta(key);
    const configured = this.config?.pairs.find((p) => p.id === rt.pair.id);
    if (configured) rt.pair = { ...rt.pair, conflictStrategy: configured.conflictStrategy };
  }

  /** The pair as a runtime should see it: keep-both while a reset pair's first sync runs. */
  private pairForRuntime(pair: SyncPair): SyncPair {
    try {
      if (this.index.getMeta(`${KEEP_BOTH_UNTIL_SYNCED}${pair.id}`) === "1" && pair.conflictStrategy !== "keep-both") {
        return { ...pair, conflictStrategy: "keep-both" };
      }
    } catch (err) {
      this.logSwallowed("read first-sync marker", err);
    }
    return pair;
  }

  async pausePair(pairId: string): Promise<void> {
    const rt = this.runtimes.get(pairId);
    if (rt) {
      // A denied sandbox grant is not a pause - there is no watcher/poller
      // to stop, and overwriting the status to "paused" here would be the
      // one thing that lets a later resumePair() mistake it for an ordinary
      // pause and flip it to "idle" (see the comment in resumePair). Leave
      // it exactly as is; only a reselect may leave this state.
      if (rt.status === "needs-permission") return;
      // Set paused FIRST - in-flight workers check this and bail out. This
      // must happen before the `await` below: awaiting the watcher's close
      // yields the event loop, and anything that read rt.status in that
      // window needs to already see "paused", not whatever ran before this
      // call.
      rt.status = "paused";
      rt.pausedByApp = false;
      this.clearRetry(rt);
      rt.poller?.stop();
      if (rt.rateLimitResumeTimer) {
        clearTimeout(rt.rateLimitResumeTimer);
        rt.rateLimitResumeTimer = null;
      }
      // A scanner parked on the queue must not stay parked through a pause.
      this.backpressures.get(pairId)?.release();
      rt.errorMessage = null;
      rt.totalFilesInBatch = 0;
      rt.completedFilesInBatch = 0;
      rt.totalBytesInBatch = 0;
      rt.completedBytesInBatch = 0;
      rt.batchStartedAt = 0;
      rt.phase = null;
      rt.scannedFiles = 0;
      rt.scannedFolders = 0;
      rt.statusText = "";
      // Nothing to flush here any more: uploads recorded themselves in the
      // index as they completed, so a resume already knows what is done.
      this.emitStatus();
      await this.closeWatcher(rt, "paused");
    }
  }

  async resumePair(pairId: string): Promise<void> {
    const rt = this.runtimes.get(pairId);
    if (rt) {
      rt.pausedByApp = false;
      if (rt.rateLimitResumeTimer) {
        clearTimeout(rt.rateLimitResumeTimer);
        rt.rateLimitResumeTimer = null;
      }
      // A denied sandbox grant outlives a pause (and a sleep/wake cycle,
      // which drives this via resumeAllTransient): resuming must not flip
      // it back to "idle" and scan a folder with no grant - there is no
      // watcher/poller to start anyway. Only a reselect (updatePair with a
      // fresh bookmark, which stops and restarts the pair) may leave this
      // state.
      if (rt.status === "needs-permission") {
        this.emitStatus();
        return;
      }
      // A held deletion outlives a pause: resuming re-asks rather than
      // silently applying or silently forgetting it.
      if (rt.pendingDeletion) {
        rt.status = "needs-confirmation";
        this.emitStatus();
        return;
      }
      // Its folder was missing when it was started: there is nothing to
      // resume, and a scan of a missing folder would call the pair in sync.
      if (!rt.watcher && !rt.poller) {
        await this.reopenPair(rt);
        return;
      }
      // No path index to rebuild any more - lookups read the index directly.
      // Whatever happened while paused was not watched: walk the tree. A
      // download pass that still winds down skips what is left of its list,
      // and says it is done when it does not see the pause any more.
      if (rt.syncing && isDownloadOnly(rt.pair)) rt.pullAll = true;
      this.letGo(rt);
      this.ensureLive(rt);
      this.emitStatus();
      this.catchUpAfterGap(rt);
    }
  }

  async pauseAll(): Promise<void> {
    // Any manual pause cancels a pending timed auto-resume.
    if (this.pauseResumeTimer) { clearTimeout(this.pauseResumeTimer); this.pauseResumeTimer = null; }
    await this.keepGlobalPause(true); // a manual pause is indefinite
    for (const [id] of this.runtimes) await this.pausePair(id);
  }

  /**
   * Write down whether everything is paused. A pair list that cannot be read
   * or written right now must not keep anyone from pausing or resuming: what
   * they asked for then holds until the app is closed.
   */
  private async keepGlobalPause(paused: boolean, until?: number): Promise<void> {
    const config = await loadConfig().catch((err) => {
      if (this.config) return this.config;
      throw err;
    });
    this.config = config;
    config.pausedGlobally = paused;
    if (until === undefined) delete config.pausedUntil;
    else config.pausedUntil = until;
    await saveConfig(config).catch((err) => {
      console.error(`[sync] Could not save that sync is ${paused ? "paused" : "resumed"}:`, err instanceof Error ? err.message : err);
    });
  }

  /** Pause everything, then auto-resume after `ms` (a "snooze"). The deadline
   *  is persisted so a crash or restart mid-snooze can't leave pausedGlobally
   *  wedged on forever - the exact trap that emptied the Sync tab in the
   *  2026-08-20 stress test. */
  async pauseAllFor(ms: number): Promise<void> {
    await this.pauseAll(); // clears any existing timer first
    if (ms > 0) {
      await this.keepGlobalPause(true, Date.now() + ms);
      this.pauseResumeTimer = setTimeout(() => {
        this.pauseResumeTimer = null;
        this.resumeAll().catch(() => {});
      }, ms);
    }
  }

  /**
   * Pause every runtime WITHOUT persisting pausedGlobally. For automatic
   * pauses (system sleep, battery): if the app dies before the matching
   * resume ever runs, the next launch must start clean instead of finding a
   * paused flag nobody set on purpose.
   */
  async pauseAllTransient(): Promise<void> {
    this.transientPause = true;
    for (const [id, rt] of this.runtimes) {
      if (!this.transientPause) return; // awake again before all were paused
      if (rt.status === "paused") continue; // by hand, or by an earlier call
      const paused = this.pausePair(id);
      rt.pausedByApp = true; // pausePair by itself means the user
      await paused;
    }
  }
  private transientPause = false;

  /** Resume what pauseAllTransient paused, without touching the persisted
   *  config. A pair the user paused by hand stays paused. */
  async resumeAllTransient(): Promise<void> {
    this.transientPause = false;
    for (const [id, rt] of [...this.runtimes]) {
      if (this.transientPause) return;
      if (rt.pausedByApp) await this.resumePair(id);
    }
  }

  async resumeAll(): Promise<void> {
    if (this.pauseResumeTimer) { clearTimeout(this.pauseResumeTimer); this.pauseResumeTimer = null; }
    await this.keepGlobalPause(false);
    // Engine never started (no session at boot, or a wedged pause) - a resume
    // is the user asking for sync to run, so try the full start path.
    if (!this.started) {
      await this.start();
      this.emitStatus();
      return;
    }
    for (const id of [...this.runtimes.keys()]) await this.resumePair(id);
    // Heal configured pairs that lost their runtime (startPair failure,
    // start skipped by a persisted pause).
    for (const pair of this.config?.pairs ?? []) {
      if (pair.enabled && !this.runtimes.has(pair.id)) {
        try {
          await this.startPair(pair);
        } catch (err: any) {
          console.error(`[sync] resumeAll startPair failed for ${pair.id}:`, err?.message ?? err);
        }
      }
    }
    this.emitStatus();
  }

  syncNow(pairId: string): void {
    const rt = this.runtimes.get(pairId);
    if (!rt) {
      // A configured pair without a runtime - the placeholder row's
      // "Sync now" is a recovery action, so start the pair.
      const pair = this.config?.pairs.find((p) => p.id === pairId);
      if (pair && this.started) {
        this.startPair(pair).catch((err: any) =>
          console.error(`[sync] syncNow startPair failed for ${pairId}:`, err?.message ?? err));
      }
      return;
    }
    this.lookAtEverything(rt);
  }

  async resolveConflict(conflictId: string, resolution: "keep-local" | "keep-remote" | "keep-both"): Promise<void> {
    const conflict = this.conflicts.get(conflictId);
    if (!conflict) return;
    const rt = this.runtimes.get(conflict.pairId);
    if (!rt) {
      this.conflicts.remove(conflictId);
      this.emitStatus();
      return;
    }

    // Remove from list immediately to prevent double-resolution
    this.conflicts.remove(conflictId);
    this.emitStatus();

    const uploadOnly = isUploadOnly(rt.pair);
    /** Keep-both: what is left to upload once neither version can be lost. */
    let toSend: { absPath: string; relPath: string } | null = null;
    // Resolve asynchronously - awaited so IPC handler propagates errors
    try {
      // Keep-remote and keep-both end with the server copy written at this
      // path (a keep-both that only uploads writes nothing here). Refused up
      // front, before the local file is trashed or moved aside: the catch
      // below ledgers it and puts the card back.
      if (resolution === "keep-remote" || (resolution === "keep-both" && !uploadOnly)) {
        const sensitive = this.sensitiveWriteRefusal(rt, toRelPath(rt.pair.localPath, conflict.localPath), false);
        if (sensitive) throw sensitive;
      }
      if (resolution === "keep-local") {
        const relPath = toRelPath(rt.pair.localPath, conflict.localPath);
        const safePath = await prepareSafeSyncPath(rt.pair.localPath, relPath, {
          kind: "file", createParents: false,
        });
        // The user chose the local copy over the server's. Sending the base
        // record's (now stale) version would 409 again and the resolution
        // would never take (fix round 1, F4). Without a base record the card
        // still names the file on the server that this is a version of.
        const folderId = this.listedFile(rt, conflict.remoteId)?.folder_id ?? this.listedFolderOf(rt, relPath);
        const send = (existingFileId?: string): Promise<void> =>
          this.uploadLocalFile(rt, safePath, relPath, { reason: "keep-local", existingFileId, folderId });
        try {
          await send(conflict.remoteId);
        } catch (err: any) {
          if (err?.message === "SESSION_EXPIRED" || isRateLimitError(err)) throw err;
          if (await this.client.getFileIntegrity(conflict.remoteId)) throw err;
          // Deleted on the server while the card was open. Nothing is left
          // there to replace, so this one is sent as a new file.
          this.dropFile(rt, conflict.remoteId);
          await send();
        }
      } else if (resolution === "keep-remote") {
        const relPath = toRelPath(rt.pair.localPath, conflict.localPath);
        await prepareSafeSyncPath(rt.pair.localPath, relPath, {
          kind: "file", createParents: false,
        });
        if (rt.pair.syncMode !== "two-way" || !this.index.getFileById(rt.pair.id, conflict.remoteId)) {
          await this.takeServerVersion(rt, conflict, relPath);
        } else {
          // Delete local state so the next reconcile treats the remote file as new and downloads it.
          // Remove the local file (to the trash, so "keep remote" is not a
          // one-way door) so the download doesn't think it's unchanged.
          await this.removeLocalFile(rt, conflict.localPath);
          this.dropFile(rt, conflict.remoteId);
          this.dropError(rt, relPath);
          // Trigger immediate poll instead of waiting up to 30s
          this.pollSoon(rt);
        }
      } else if (resolution === "keep-both" && uploadOnly) {
        const relPath = toRelPath(rt.pair.localPath, conflict.localPath);
        const safePath = await prepareSafeSyncPath(rt.pair.localPath, relPath, {
          kind: "file", createParents: false,
        });
        await stat(longPath(safePath)); // gone here: there is only one version to keep
        await this.copyServerVersionAside(rt, conflict, relPath);
        toSend = { absPath: safePath, relPath };
      } else if (resolution === "keep-both") {
        const originalRelPath = toRelPath(rt.pair.localPath, conflict.localPath);
        const safeOriginal = await prepareSafeSyncPath(rt.pair.localPath, originalRelPath, {
          kind: "file", createParents: false,
        });
        // The copy's name has to say WHEN this forked and WHERE the other
        // version came from - that is what the user needs to pick a side.
        // Date alone collided on a fast edit-sync-edit cycle; the naming rules
        // (and the numbered tie-break) live in conflict-name.ts.
        const dir = dirname(safeOriginal);
        const copyName = conflictCopyName({
          fileName: basename(conflict.localPath),
          at: new Date(),
          device: hostname(),
          taken: (candidate) => existsSync(longPath(join(dir, candidate))),
          fits: (candidate) => diskTakesName(dir, candidate),
        });
        const conflictRelPath = toRelPath(rt.pair.localPath, join(dirname(conflict.localPath), copyName));
        const conflictPath = await prepareSafeSyncPath(rt.pair.localPath, conflictRelPath, {
          kind: "file", createParents: false,
        });

        await prepareSafeSyncPath(rt.pair.localPath, originalRelPath, { kind: "file", createParents: false });
        await prepareSafeSyncPath(rt.pair.localPath, conflictRelPath, { kind: "file", createParents: false });
        // The copy name was free a moment ago; never replace a file that
        // took it since.
        await moveNoReplace(longPath(safeOriginal), longPath(conflictPath));

        const mode = rt.pair.syncMode || "push-safe";
        if (mode === "pull" || mode === "pull-safe") {
          // Download-only pair: the copy stays on this device and nothing is
          // sent. The vacated original is refilled by the next poll, which has
          // to look at every file for it: this one did not change on the
          // server. One asked for now would be dropped while a pull run is in
          // progress, so it waits for that run to end.
          rt.pullAll = true;
          if (rt.syncing) rt.repollAfterSync = true;
          else this.pollSoon(rt);
        } else {
          toSend = { absPath: conflictPath, relPath: conflictRelPath };
        }
      }

      console.log(`[sync] Conflict resolved (${resolution}): ${conflict.remoteName}`);
    } catch (err: any) {
      console.error(`[sync] Failed to resolve conflict: ${err.message}`);
      if (err instanceof UnsafeSyncPathError) {
        this.recordUnsafePath(rt, toRelPath(rt.pair.localPath, conflict.localPath), err);
      }
      // Re-add conflict if resolution failed so user can retry
      this.conflicts.add(conflict);
      this.emitStatus();
      throw err;
    }
    if (!toSend) return;

    // Outside the try above: neither version can be lost any more, so a
    // failure from here on is an upload that failed, not a conflict. It is
    // listed as one and sent again by the next pass.
    try {
      await this.uploadLocalFile(rt, toSend.absPath, toSend.relPath);
    } catch (err: any) {
      if (err?.message !== "SESSION_EXPIRED" && !isRateLimitError(err)) {
        this.putError(rt, {
          filePath: toSend.relPath,
          error: err?.message ?? String(err),
          retryCount: this.index.getError(rt.pair.id, toSend.relPath)?.retryCount ?? 0,
          lastAttemptAt: Date.now(),
          permanent: false,
          kind: "upload",
        });
        this.emitStatus();
      }
      throw err;
    }
  }

  getConflicts(): SyncConflict[] {
    return [...this.conflicts.list()];
  }

  /** One page of conflicts for the Issues tab; see SyncStatus.unresolvedConflictCount. */
  async listConflicts(query: ConflictPageQuery): Promise<ConflictPage> {
    return pageConflicts(this.conflicts.list(), query);
  }

  /**
   * Resolve every conflict in these pairs the same way. Returns at once with
   * how many were taken on: a few thousand keep-local uploads would outlive
   * any RPC timeout, and the Issues count already shows the list draining.
   * Works on a snapshot of ids, so a resolution that fails (and is re-queued
   * by resolveConflict) is not retried in a loop.
   */
  async resolveConflicts(pairIds: string[], resolution: ConflictResolution): Promise<{ queued: number }> {
    if (this.bulkResolving) return { queued: 0 };
    const wanted = new Set(pairIds);
    const ids = this.conflicts.list().filter((c) => wanted.has(c.pairId)).map((c) => c.id);
    if (ids.length === 0) return { queued: 0 };
    this.bulkResolving = true;
    void (async () => {
      let failed = 0;
      try {
        for (const id of ids) {
          if (this.stopped) break;
          await this.resolveConflict(id, resolution).catch(() => { failed++; });
        }
      } finally {
        this.bulkResolving = false;
        if (failed > 0) console.warn(`[sync] Bulk ${resolution}: ${failed} of ${ids.length} conflict(s) could not be resolved`);
      }
    })();
    return { queued: ids.length };
  }

  isRunning(): boolean {
    return this.started;
  }

  /** Main pushes a new budget when device facts or memory pressure change. */
  setResourceBudget(budget: ResourceBudget): void {
    const wasDeferred = this.budget.deferBackgroundWork;
    this.budget = budget;
    // Everything below reads the budget live, so applying it is just
    // nudging the pieces that cached a number.
    this.transferSemaphore.updateMax(this.transferLimit());
    if (this.limitedIndex) this.applyIndexLimits(this.limitedIndex);
    for (const bp of this.backpressures.values()) {
      bp.setMarks({ high: budget.opsHighWater, low: budget.opsLowWater });
    }
    if (wasDeferred && !budget.deferBackgroundWork) this.resumeBackgroundWork();
    this.emit("budget-changed", budget);
  }

  /** Notify sync engine that the app window visibility changed.
   *  When hidden (tray), pollers slow down to save API calls. */
  setAppVisible(visible: boolean): void {
    this.appVisible = visible;
    for (const [, rt] of this.runtimes) {
      rt.poller?.setAppVisible(visible);
    }
  }

  getClient(): RemoteClient {
    return this.client;
  }

  /**
   * Folder tree for the workspace picker.
   *
   * Exists as an engine method rather than a `getClient()` reach-through
   * because a RemoteClient cannot cross the utilityProcess boundary, and the
   * picker was the only caller that ever wanted the client itself.
   */
  async getFolderTree(workspaceId: string): Promise<import("./types").RemoteFolderInfo[]> {
    return this.client.getFolderTree(workspaceId);
  }

  /**
   * The dosya file or folder a path inside a synced folder stands for, from
   * the index (File Explorer's "Share with dosya" / "Copy dosya link"). Null
   * when the path is in no synced folder or has not been synced yet.
   */
  async lookupRemote(absPath: string): Promise<DosyaItemRef | null> {
    if (typeof absPath !== "string" || !absPath) return null;
    const key = absKey(absPath).replace(/[\\/]+$/, "");
    for (const pair of this.config?.pairs ?? []) {
      const rootKey = absKey(pair.localPath).replace(/[\\/]+$/, "");
      if (key !== rootKey && !key.startsWith(rootKey + sep)) continue;
      const name = basename(absPath);
      const relPath = key === rootKey ? "" : toRelPath(pair.localPath, absPath);
      if (relPath.startsWith("..")) return null;
      if (!relPath) {
        return pair.remoteFolderId
          ? { workspaceId: pair.workspaceId, kind: "folder", id: pair.remoteFolderId, name: pair.remoteFolderName || name }
          : null;
      }
      const file = this.index.getFileByPath(pair.id, relPath);
      if (file) return { workspaceId: pair.workspaceId, kind: "file", id: file.remoteId, name };
      const folder = this.index.getFolder(pair.id, relPath);
      if (folder) return { workspaceId: pair.workspaceId, kind: "folder", id: folder.remoteId, name };
      return null;
    }
    return null;
  }

  /**
   * The two-way initial listing, through the pair's poller into its remote
   * store. Null when the endpoint gave no listing (retry on the next poll);
   * a truncated listing is IncompleteListingError, as for the fetch below.
   */
  private async fetchInitialListing(rt: PairRuntime, poller: RemotePoller): Promise<RemoteListing | null> {
    rt.statusText = "Checking for changes...";
    this.emitStatus();
    try {
      const listing = await poller.fetchSnapshot((filesSoFar) => {
        rt.statusText = `Checking for changes... ${filesSoFar.toLocaleString()} remote files`;
        this.markProgress(rt, `Fetched ${filesSoFar.toLocaleString()} remote files so far...`);
        this.emitStatus();
      });
      return listing as RemoteListing;
    } catch (err) {
      if (err instanceof TruncatedListingError) throw new IncompleteListingError();
      if (err instanceof SnapshotUnavailableError) return null;
      throw err;
    }
  }

  /**
   * Record what the server has when nothing is recorded yet, so a file that is
   * on both sides is compared instead of being sent as a new one. The rows say
   * nothing about this computer: each is confirmed when its file is found here
   * and is the same (the scan's date check, a content check, or the
   * reconciler's conflict).
   * Used by both push-mode (scanAndUpload) and two-way (runInitialReconcile).
   */
  private async prePopulateStateFromRemote(rt: PairRuntime, listing?: RemoteListing): Promise<RemoteSnapshot | null> {
    const { pair, state } = rt;
    if (this.index.countFiles(pair.id) > 0 || !pair.remoteFolderId) return null;
    if (listing) {
      this.seedBaseFromListing(rt, listing);
      return null;
    }

    rt.statusText = "Comparing with server...";
    this.log(pair.id, "Fetching remote file list...");
    this.emitStatus();

    // Streamed: the listing goes page by page into a temporary on-disk
    // listing (the two-way store's own code, under a pair id of its own) and
    // the base rows are seeded from it, so a large tree is never held in
    // memory as one snapshot. Dropped again whatever happens; a crash leaves
    // rows that the next seed sweeps and the startup prune removes.
    const store = new SqliteRemoteStore(this.index, `${pair.id}#seed`, pair.remoteFolderId);
    store.discard();
    try {
      store.beginFull();
      let firstPage = true;
      let fast: Awaited<ReturnType<RemoteClient["fetchSnapshotFast"]>>;
      try {
        fast = await this.client.fetchSnapshotFast(
          pair.workspaceId,
          pair.remoteFolderId,
          undefined,
          (filesSoFar) => {
            rt.statusText = `Comparing with server... ${filesSoFar.toLocaleString()} remote files`;
            this.markProgress(rt, `Fetched ${filesSoFar.toLocaleString()} remote files so far...`);
            this.emitStatus();
          },
          (page) => {
            if (firstPage) {
              store.fullFolders(page.folders);
              firstPage = false;
            }
            store.fullFilesPage(page.files);
          },
          // What the files here are compared with (confirmedRecord): without
          // it every file whose date differs would cost a request.
          { hashes: true },
        );
      } catch (err) {
        store.abortFull();
        throw err;
      }
      if (!fast) {
        store.abortFull();
        return null;
      }
      // A partial listing must never seed base rows or feed the reconciler.
      if (fast.truncated) {
        store.abortFull();
        throw new IncompleteListingError();
      }
      // A client that ignored the page callback handed the listing back whole.
      if (firstPage) store.fullFolders(fast.folders);
      if (fast.files.length > 0) store.fullFilesPage(fast.files);
      store.endFull();
      this.seedBaseFromListing(rt, store);
    } finally {
      store.discard();
    }
    return null;
  }

  /**
   * prePopulateStateFromRemote's seeding step for a listing already held by
   * the two-way store: the same rows, read by streaming the listing instead
   * of from an in-memory snapshot.
   */
  private seedBaseFromListing(rt: PairRuntime, listing: RemoteListing): void {
    const { pair } = rt;
    this.clearUnknownParentErrors(rt);
    const unknownParent: RemoteFileInfo[] = [];
    const folderPathMap = listing.folderPaths();
    this.index.transaction(() => {
      for (const [id, f] of listing.folders) {
        const relPath = folderPathMap.get(id);
        if (relPath && !this.remotePathIgnored(rt, relPath, true)) {
          this.putFolder(rt, {
            remoteId: id, remoteName: f.name, remoteParentId: f.parent_id,
            localPath: relPath, syncedAt: Date.now(),
          });
        }
      }
      for (const { info: f, relPath } of listing.iterFiles()) {
        if (relPath === null) { unknownParent.push(f); continue; }
        if (this.remotePathIgnored(rt, relPath, false)) continue;
        this.putFile(rt, {
          remoteId: f.id, remoteName: f.name, remoteFolderId: f.folder_id,
          remoteSizeBytes: f.size_bytes, remoteUpdatedAt: f.updated_at,
          remoteVersion: f.current_version, localPath: relPath,
          localSizeBytes: f.size_bytes, localMtimeMs: 0, syncedAt: Date.now(),
          listed: listedContent(f),
        });
      }
    });
    if (unknownParent.length > 0) this.recordUnknownParents(rt, unknownParent);
    this.log(pair.id, `Found ${listing.fileCount().toLocaleString()} files and ${listing.folders.size.toLocaleString()} folders on server`);
  }

  /**
   * Initial reconcile for two-way mode.
   * Fetches remote snapshot, pre-populates state, runs reconciler,
   * and executes download/upload actions - all before the poller starts.
   */
  private async runInitialReconcile(pairId: string): Promise<void> {
    const rt = this.runtimes.get(pairId);
    // Also bail while stopped or paused: a trigger racing a logout/pause
    // must not flip the pair back to "syncing" mid-teardown.
    if (!rt || this.stopped || rt.syncing || isParked(rt)) return;

    rt.syncing = true;
    rt.status = "syncing";
    rt.phase = "scanning";
    rt.statusText = "Connecting to server...";
    this.beginSyncCycle(rt);
    this.log(pairId, "Starting initial sync...");
    this.emitStatus();

    try {
      let snapshot: RemoteSnapshot | RemoteListing | null = null;
      if (rt.poller?.isStoreBacked()) {
        // Two-way: the listing goes straight into the pair's remote store
        // (on disk, page by page) through the poller, which then starts
        // with a delta instead of fetching the whole tree a second time.
        const listing = await this.fetchInitialListing(rt, rt.poller);
        if (listing) {
          await this.prePopulateStateFromRemote(rt, listing);
          snapshot = listing;
        }
      } else {
        // Pre-populate state from remote if empty
        snapshot = await this.prePopulateStateFromRemote(rt);
      }

      // If we didn't get a snapshot from pre-populate (state wasn't empty), fetch one now
      if (!snapshot && !rt.poller?.isStoreBacked()) {
        rt.statusText = "Checking for changes...";
        this.emitStatus();
        const fast = await this.client.fetchSnapshotFast(
          rt.pair.workspaceId,
          rt.pair.remoteFolderId,
          undefined,
          (filesSoFar) => {
            rt.statusText = `Checking for changes... ${filesSoFar.toLocaleString()} remote files`;
            this.markProgress(rt, `Fetched ${filesSoFar.toLocaleString()} remote files so far...`);
            this.emitStatus();
          },
        );
        if (fast?.truncated) throw new IncompleteListingError();
        if (fast) {
          snapshot = {
            files: new Map(fast.files.map(f => [f.id, f] as const)),
            folders: new Map(fast.folders.map(f => [f.id, f] as const)),
          };
        }
      }

      if (!snapshot) {
        // Nothing was compared, so "in sync" would be a guess.
        this.log(pairId, "Could not fetch remote state - will retry on next poll");
        this.failRun(rt, new SnapshotUnavailableError());
        return;
      }

      // Run reconciler
      rt.statusText = "Scanning local files...";
      this.emitStatus();
      this.clearUnknownParentErrors(rt);
      this.clearCaseCollisionErrors(rt);
      rt.notices.delete("deletions-held");
      const actions = await reconcileWindowed(rt.pair, snapshot, this.baseViewFor(rt), this.windowIo(rt), this.fullPlanWindow(), (files, folders) => {
        rt.scannedFiles = files;
        rt.scannedFolders = folders;
        rt.statusText = `Scanning local files... ${files.toLocaleString()} files, ${folders.toLocaleString()} folders`;
        this.markProgress(rt, `Scanned ${files.toLocaleString()} local files, ${folders.toLocaleString()} folders...`);
        this.emitStatus();
      }, (skipped) => this.reportSkippedTooLarge(rt, skipped), (files) => this.recordUnknownParents(rt, files),
         (count, reason) => this.reportSuppressedDeletions(rt, count, reason),
         (ids) => ids.forEach(id => this.dropFile(rt, id)),
           (groups) => this.recordCaseCollisions(rt, groups));

      if (this.stopped || (rt.status as SyncPairStatus) === "paused") return;

      if (actions.length === 0) {
        this.log(pairId, "Everything up to date");
      } else {
        const downloads = actions.filter(a => a.type === "download-new" || a.type === "download-update").length;
        const uploads = actions.filter(a => a.type === "upload-new" || a.type === "upload-update").length;
        const deletes = actions.filter(a => a.type === "delete-local" || a.type === "delete-remote").length;
        this.log(pairId, `Reconcile: ${downloads} downloads, ${uploads} uploads, ${deletes} deletes`);
      }

      await this.executeActions(rt, actions);
      await this.flushSyncFlags();

      if (this.stopped || (rt.status as SyncPairStatus) === "paused") return;

      await this.forgetGoneFolders(rt);
      this.forgetUnlisted(rt, snapshot);
      this.finishRun(rt);
      this.putPairMeta(rt, { lastFullSyncAt: Date.now(), lastRemotePollAt: Date.now() });
      this.log(pairId, "Initial sync complete");
    } catch (err: any) {
      if (this.stopped || (rt.status as SyncPairStatus) === "paused") return;
      if (err instanceof IncompleteListingError) {
        // Same outcome as a failed fetch: leave the index alone, try again.
        this.log(pairId, INCOMPLETE_LISTING_MESSAGE);
      }
      this.failRun(rt, err);
    } finally {
      if ((rt.status as SyncPairStatus) !== "rate-limited") {
        rt.totalFilesInBatch = 0;
        rt.completedFilesInBatch = 0;
        rt.totalBytesInBatch = 0;
        rt.completedBytesInBatch = 0;
        rt.batchStartedAt = 0;
        rt.phase = null;
        rt.scannedFiles = 0;
        rt.scannedFolders = 0;
        rt.statusText = "";
      }
      this.endRun(rt);
      this.requestQueuedReconcile(rt);
    }
  }

  /**
   * Clean up orphaned .dosya-sync-tmp files left by crashed downloads.
   * Skips excluded subtrees (the sync never writes temps there, and walking
   * a node_modules-sized tree for nothing slows every pair start).
   */
  private async cleanupTempFiles(pair: SyncPair, dir = pair.localPath): Promise<void> {
    let entries;
    try { entries = await readdir(longPath(dir), { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isFile() && (entry.name.endsWith(".dosya-sync-tmp") || entry.name.endsWith(".dosya-sync-tmp.meta"))) {
        await unlink(longPath(fullPath)).catch(() => {});
      } else if (entry.isDirectory() && !shouldIgnoreEntry(entry.name, true, pair.excludedPatterns, fullPath, false, toRelPath(pair.localPath, fullPath))) {
        await this.cleanupTempFiles(pair, fullPath);
      }
    }
  }

  /** Add a log entry visible in the UI Activity tab. */
  private log(pairId: string, message: string): void {
    this.logs.push({ timestamp: Date.now(), pairId, message });
    if (this.logs.length > SyncEngine.MAX_LOGS) {
      this.logs = this.logs.slice(-SyncEngine.MAX_LOGS);
    }
  }

  private emitStatus(): void {
    // Guard: don't emit after engine is torn down (listeners may be gone)
    if (!this.started && this.runtimes.size === 0) return;

    // Throttle: during large batch operations (scans, reconciles), status
    // events fire on every file. Coalesce them into at most one emission
    // per 500ms to avoid flooding IPC and burning CPU on serialization.
    if (this.statusTimer) {
      this.statusDirty = true;
      return;
    }
    this.emit("status-changed", this.getStatus());
    this.statusTimer = setTimeout(() => {
      this.statusTimer = null;
      if (this.statusDirty) {
        this.statusDirty = false;
        if (!this.started && this.runtimes.size === 0) return;
        this.emit("status-changed", this.getStatus());
      }
    }, 500);
  }
}
