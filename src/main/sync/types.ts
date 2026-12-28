// ── Persisted Configuration ─────────────────────────────────────────

export type SyncMode =
  | "two-way"        // Full Sync - mirror both directions
  | "push"           // Push to Cloud - local changes → cloud, ignore cloud changes
  | "push-safe"      // Protect & Upload - upload only, never delete on cloud
  | "pull"           // Pull from Cloud - cloud changes → local, ignore local changes
  | "pull-safe";     // Save to Device - download only, never delete locally

export interface SyncPair {
  id: string;
  workspaceId: string;
  workspaceName: string;
  remoteFolderId: string | null;
  remoteFolderName: string;
  localPath: string;
  /**
   * Security-scoped bookmark for `localPath`, Mac App Store builds only.
   * Absent on every pair created by a Developer ID build and on pairs saved
   * before this field existed; both read as "no-bookmark" in the sandbox.
   */
  bookmark?: string;
  selectiveFolders: SelectiveFolder[];
  /** User-configured patterns to exclude from sync (e.g. "node_modules", ".env", "*.log"). */
  excludedPatterns: string[];
  region: string;
  pollIntervalMs: number;
  syncMode: SyncMode;
  conflictStrategy: "last-write-wins" | "keep-both";
  enabled: boolean;
  createdAt: number;
  /**
   * Write paths from the server that can run code or grant access on this
   * computer (`.vscode/tasks.json`, `.npmrc`, a shell rc file, a PowerShell
   * profile: sensitive-path.ts). Absent or false: such files are skipped and
   * listed, never written (bounty report 2026-12-13). Set only by the main
   * process after a native confirmation (sync:set-allow-sensitive); the
   * renderer cannot pass it on sync:add-pair or sync:update-pair.
   */
  allowSensitive?: boolean;
}

export interface SelectiveFolder {
  folderId: string;
  folderName: string;
  included: boolean;
}

export interface SyncConfig {
  pairs: SyncPair[];
  globalPollIntervalMs: number;
  pausedGlobally: boolean;
  /** Epoch ms deadline for a timed pause ("snooze"). Persisted so a crash
   *  mid-snooze can't leave pausedGlobally stuck on across restarts. */
  pausedUntil?: number;
  maxConcurrentTransfers: number;
  /** Upload/download rate caps in bytes/sec. 0 or undefined = unlimited. */
  maxUploadBytesPerSec?: number;
  maxDownloadBytesPerSec?: number;
  /** Pause all sync while the machine is running on battery. */
  pauseOnBattery?: boolean;
  /** User ID that owns this sync config. Used to detect account switches. */
  userId?: string;
}

export const DEFAULT_SYNC_CONFIG: SyncConfig = {
  pairs: [],
  globalPollIntervalMs: 30_000,
  pausedGlobally: false,
  maxConcurrentTransfers: 3,
  maxUploadBytesPerSec: 0,
  maxDownloadBytesPerSec: 0,
  pauseOnBattery: false,
};

// ── Persisted Sync State (per pair) ─────────────────────────────────

export interface SyncFileRecord {
  remoteId: string;
  remoteName: string;
  remoteFolderId: string | null;
  remoteSizeBytes: number;
  remoteUpdatedAt: number;
  remoteVersion: number;
  localPath: string; // relative to sync pair root
  localSizeBytes: number;
  localMtimeMs: number;
  /**
   * The file's change time (ctime) when its size and date were last read on
   * this computer, when known. A tool that writes a file and puts its old
   * date back (cp -p, rsync -t, a restore, some editors) leaves size and
   * mtime as recorded; the ctime moves all the same, because only the kernel
   * sets it. A row whose ctime differs from the disk's is hashed before it is
   * called unchanged (audit F6). Absent on rows older than schema 11 and on
   * rows written without a fresh stat: then only size and mtime are compared.
   * Persisted as files.local_ctime_ms.
   */
  localCtimeMs?: number;
  syncedAt: number;
  /** MD5 hash of file content. Used to detect actual changes vs mtime-only changes. */
  contentHash?: string;
  /**
   * True when localMtimeMs came from a real stat of the file on this
   * computer. Only read when localMtimeMs is 0: a row adopted from the
   * server listing carries 0 until a transfer confirms it on disk, and a
   * real file can also have mtime 0 (1970-01-01, reproducible builds,
   * archive exports). Absent with localMtimeMs 0 means adopted, which is
   * what every row written before this field meant. Persisted as
   * files.disk_mtime_ms (see index-db.ts).
   */
  onDisk?: boolean;
  /**
   * Only on an adopted row (see onDisk): the file's own date in whole seconds
   * and its SHA-256, as the server's list gave them; null for what it did not
   * say. A file that is here already is held against them, because the same
   * name and size do not make it the same file. Kept with the row, so a first
   * scan that is cut short goes on without asking or reading twice.
   */
  listed?: { mtimeSeconds: number | null; sha256: string | null };
}

export interface SyncFolderRecord {
  remoteId: string;
  remoteName: string;
  remoteParentId: string | null;
  localPath: string; // relative to sync pair root
  syncedAt: number;
}

export interface SyncFileError {
  filePath: string;
  error: string;
  retryCount: number;
  lastAttemptAt: number;
  permanent: boolean; // true for errors that won't resolve by retrying (permission, quota)
  /**
   * What failed, for the rules that must not guess from the message text.
   * Absent on rows written before kinds existed (or rewritten by an older
   * app since), which the deletion gate treats with the old caution.
   */
  kind?: SyncErrorKind;
}

/**
 * The kind of a ledger row. "download", "case-collision", "unsafe-path",
 * "missing-parent" and "unknown-parent" can mean the file was never written
 * on this computer, so its absence is not a deletion (deletion-guard.ts).
 * "deletion-held" is the row the gate itself writes when it keeps a cloud
 * copy.
 */
export type SyncErrorKind =
  | "download"
  | "case-collision"
  | "unsafe-path"
  | "missing-parent"
  | "unknown-parent"
  | "upload"
  | "refusal"
  | "local"
  | "deletion-held"
  | "other";

export interface SyncPairState {
  pairId: string;
  lastRemotePollAt: number;
  lastFullSyncAt: number;
  rootFolderCreated: boolean;
  files: Record<string, SyncFileRecord>; // keyed by remoteId
  folders: Record<string, SyncFolderRecord>; // keyed by relative path
  fileErrors: Record<string, SyncFileError>; // keyed by relative path
}

export const EMPTY_PAIR_STATE = (pairId: string): SyncPairState => ({
  pairId,
  lastRemotePollAt: 0,
  lastFullSyncAt: 0,
  rootFolderCreated: false,
  files: {},
  folders: {},
  fileErrors: {},
});

// ── Runtime State (in-memory) ───────────────────────────────────────

export type SyncPairStatus =
  | "idle"
  | "syncing"
  | "paused"
  | "error"
  | "offline"
  | "rate-limited"
  /** Held: a large local deletion is waiting for the user to confirm or
   *  keep the cloud copies (see PendingDeletionStatus). Nothing syncs until
   *  they decide. */
  | "needs-confirmation"
  /** Sandboxed (Mac App Store) builds only: macOS no longer grants access to
   *  the folder. The fix is a reselect, never a retry. */
  | "needs-permission";

export type TransferDirection = "upload" | "download";

export interface ActiveTransfer {
  pairId: string;
  filePath: string;
  fileName: string;
  direction: TransferDirection;
  bytesTotal: number;
  bytesTransferred: number;
  startedAt: number;
}

export interface SyncConflict {
  id: string;
  pairId: string;
  localPath: string;
  remoteName: string;
  remoteId: string;
  localMtimeMs: number;
  remoteUpdatedAt: number;
  localSizeBytes: number;
  remoteSizeBytes: number;
  detectedAt: number;
}

export interface SyncLogEntry {
  timestamp: number;
  pairId: string;
  message: string;
}

export interface SyncStatus {
  pairs: SyncPairRuntimeStatus[];
  globalPaused: boolean;
  activeTransfers: ActiveTransfer[];
  /** Counts only. The list itself is fetched a page at a time with
   *  listConflicts: a runaway folder once held 7,000+ conflicts, and shipping
   *  all of them on every status tick (engine -> main -> renderer) cost
   *  megabytes per tick. */
  unresolvedConflictCount: number;
  conflictCountByPair: Record<string, number>;
  recentLogs: SyncLogEntry[];
  /** Files that failed to sync across every pair (Contract 9). The tray's
   *  "All synced" is a lie whenever this is non-zero. */
  fileErrorCount: number;
  /** A platform switch has paused this surface - see remote-client.ts's
   *  MaintenanceError and SyncEngine.setMaintenance. Cleared the same way an
   *  offline pair clears: the next successful round trip proves the switch
   *  is back on. */
  maintenance?: boolean;
}

/** One page of unresolved conflicts, oldest first. */
export interface ConflictPageQuery {
  /** Only these pairs; omitted = every pair. */
  pairIds?: string[];
  offset: number;
  limit: number;
}

export interface ConflictPage {
  conflicts: SyncConflict[];
  /** Matching conflicts across every page. */
  total: number;
}

export type ConflictResolution = "keep-local" | "keep-remote" | "keep-both";

/** One failed file as the UI sees it (Contract 9). */
export interface SyncFileErrorStatus {
  path: string;
  message: string;
  /** True when retrying by itself will not help (permission, quota, or the
   *  retry ladder ran out). The Sync page's Retry resets it. */
  permanent: boolean;
  /** Epoch ms of the last attempt. */
  at: number;
}

/**
 * A large local deletion the engine refused to mirror to the cloud until the
 * user says so. Held in the runtime and surfaced on the pair's status; the
 * Sync page renders the question and calls confirm/dismiss.
 */
/** Which side the deletion came from: "local" = files disappeared from this
 *  computer and would be deleted from the cloud; "remote" = files were deleted
 *  on the server and would be removed from this computer (audit S3b). */
export type DeletionDirection = "local" | "remote";

export interface PendingDeletionStatus {
  /** Files that would be deleted on the other side. */
  count: number;
  direction: DeletionDirection;
  /** A few of their relative paths, for the banner. */
  sample: string[];
  /** Epoch ms when the deletion was held. */
  heldAt: number;
}

/** A non-fatal, user-visible condition attached to a pair. */
export interface SyncNotice {
  kind: "degraded-watch" | "files-skipped" | "conflict-copy" | "deletions-held" | "sync-trash" | "sensitive-skipped";
  message: string;
}

export interface SyncPairRuntimeStatus {
  pairId: string;
  workspaceId: string;
  workspaceName: string;
  remoteFolderName: string;
  localPath: string;
  syncMode: SyncMode;
  /** SyncPair.allowSensitive, so the pair menu can offer to turn it off. */
  allowSensitive?: boolean;
  status: SyncPairStatus;
  lastSyncedAt: number | null;
  errorMessage: string | null;
  /**
   * Non-fatal conditions the user needs to know about while the pair keeps
   * working - live watching downgraded to periodic rescans, files skipped for
   * being too large. These are not errors (`status` stays idle/syncing), so
   * they had nowhere to surface and only ever reached a console warning.
   */
  notices: SyncNotice[];
  /** Files that failed to sync, newest first, capped (see status-assembly). */
  fileErrors: SyncFileErrorStatus[];
  /** The TRUE number of failed files for this pair - the list above is capped. */
  fileErrorCount: number;
  /** Non-null while status is "needs-confirmation". */
  pendingDeletion: PendingDeletionStatus | null;
  /** Files still waiting to be transferred this cycle (queued ops, or the
   *  batch remainder for the two-way executor). 0 when idle. */
  filesInQueue: number;
  /** Total files in the current batch operation (scan/reconcile). 0 when idle. */
  totalFilesInBatch: number;
  /** Files completed so far in the current batch. */
  completedFilesInBatch: number;
  /** Total bytes across all files in the current batch. */
  totalBytesInBatch: number;
  /** Bytes completed so far in the current batch. */
  completedBytesInBatch: number;
  /** Timestamp when the current batch started (for ETA calculation). */
  batchStartedAt: number;
  /** Timestamp when the current sync cycle began, including the prep phases
   *  (snapshot fetch + local scan) before any transfer. 0 when idle. Lets the
   *  UI show elapsed time during the indeterminate "scanning" phase. */
  syncStartedAt: number;
  /** "scanning" while walking the tree, "transferring" during uploads, null when idle. */
  phase: "scanning" | "transferring" | null;
  /** Number of files discovered so far during the scan walk. */
  scannedFiles: number;
  /** Number of folders discovered so far during the scan walk. */
  scannedFolders: number;
  /** Human-readable status text describing what the engine is doing right now. */
  statusText: string;
}

// ── Remote Data Shapes ──────────────────────────────────────────────

export interface RemoteFileInfo {
  id: string;
  name: string;
  size_bytes: number;
  mime_type: string;
  extension: string | null;
  region: string;
  folder_id: string | null;
  updated_at: number;
  current_version: number;
  /** The file's own modification time (unix seconds) as the uploader
   *  declared it - applied to downloads so the date survives the round
   *  trip. Absent or null when the server does not know it. */
  source_modified_at?: number | null;
  /** SHA-256 of the current version, in a list that was asked for hashes.
   *  Null while the server has none. */
  content_hash?: string | null;
}

export interface RemoteFolderInfo {
  id: string;
  name: string;
  parent_id: string | null;
  file_count: number;
}

export interface LocalFileStat {
  sizeBytes: number;
  mtimeMs: number;
  /** Change time, when the stat carried one (see SyncFileRecord.localCtimeMs). */
  ctimeMs?: number;
  isDirectory: boolean;
}

// ── Sync Actions (output of reconciler) ─────────────────────────────

export type SyncAction =
  | { type: "download-new"; remoteFile: RemoteFileInfo; localDir: string }
  | {
      type: "download-update";
      remoteFile: RemoteFileInfo;
      localPath: string;
      existingRecord: SyncFileRecord;
      /** The local file as the planner saw it at scan time. The executor
       *  refuses the rename only if the file changed AFTER this point; an edit
       *  the planner already weighed (last-write-wins) is overwritten as
       *  planned. Absent when the planner did not look at the local file
       *  (the remote-only fast path), in which case the base record is the
       *  baseline. */
      expectedLocal?: { sizeBytes: number; mtimeMs: number };
    }
  | {
      type: "upload-new";
      localPath: string;
      remoteFolderId: string | null;
      stat: LocalFileStat;
      fileName: string;
    }
  | {
      type: "upload-update";
      localPath: string;
      existingRecord: SyncFileRecord;
      stat: LocalFileStat;
      /** Same size, new date (audit F21): hash first, upload only when the bytes differ. */
      checkContent?: boolean;
    }
  | { type: "delete-local"; localPath: string; record: SyncFileRecord }
  | { type: "delete-remote"; remoteId: string; record: SyncFileRecord }
  | { type: "move-local"; oldLocalPath: string; newLocalPath: string; remoteFile: RemoteFileInfo; record: SyncFileRecord }
  /** The same file renamed on this disk (two-way: a case-only rename on a
   *  case-folding filesystem). The server copy is renamed; no bytes move. */
  | { type: "move-remote"; oldLocalPath: string; newLocalPath: string; record: SyncFileRecord }
  | {
      type: "create-remote-folder";
      localPath: string;
      parentRemoteId: string | null;
      name: string;
    }
  | {
      type: "create-local-folder";
      remoteFolderId: string;
      localDir: string;
      name: string;
    }
  | { type: "conflict"; conflict: SyncConflict };

/** A dosya file or folder that a local path stands for (File Explorer's Share / Copy link). */
export interface DosyaItemRef {
  workspaceId: string;
  kind: "file" | "folder";
  id: string;
  name: string;
}
