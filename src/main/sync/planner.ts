import type { SyncFileRecord, SyncFolderRecord, SyncMode } from "./types";

/**
 * The planner: the one place that decides what sync should DO.
 *
 * Pure by construction - no filesystem, no network, no clock, no electron,
 * no mutation of its inputs. It takes three trees and returns a list of
 * operations:
 *
 *   remote (what the server has) + local (what the disk has) + base (what
 *   both sides agreed on at the last successful sync) → PlanOp[]
 *
 * Purity is the whole point: it makes the decision layer exhaustively
 * testable, which is what the property harness (planner.property.test.ts)
 * relies on to machine-check "never destroy data the base tree didn't
 * confirm". Every sync mode is a FILTER over this one output - there is no
 * second code path (the old engine had two, which is why a depth cap and an
 * EACCES report existed in one and not the other).
 *
 * Two things it deliberately cannot do, and why:
 *  - It cannot hash a file (that is I/O), so where content has to be checked
 *    it emits `check-content` and the executor resolves it into an
 *    `upload-update` or a no-op.
 *  - It cannot mint ids or timestamps (that would break determinism, which
 *    property P4 asserts), so a conflict op carries the facts and the caller
 *    stamps id/detectedAt.
 *
 * KEYS: every view is keyed by the SAME canonical relative path form - forward
 * slashes, NFC, and case-folded where the filesystem is case-insensitive. The
 * callers that build the views own that normalization (they are the I/O side);
 * the planner only compares keys it is given. Each entry still carries its
 * display path for the executors to use.
 */

// ── Views ───────────────────────────────────────────────────────────

export interface LocalFile {
  /** Display path (case/NFC preserved), relative to the pair root. */
  relPath: string;
  sizeBytes: number;
  mtimeMs: number;
  /** Change time, when the scan carried one (see SyncFileRecord.localCtimeMs). */
  ctimeMs?: number;
  /**
   * Whole-file content hash, supplied ONLY for rename candidates - local
   * files with no base record whose size matches a base row that has gone
   * missing. Hashing is I/O, so the engine does it for that small set and
   * passes the result in; the planner stays pure.
   */
  contentHash?: string;
}

export interface RemoteFile {
  remoteId: string;
  relPath: string;
  name: string;
  folderId: string | null;
  sizeBytes: number;
  /** Server updated_at, in SECONDS (matches RemoteFileInfo.updated_at). */
  updatedAt: number;
  version: number;
}

export interface RemoteFolder {
  remoteId: string;
  relPath: string;
  name: string;
  parentId: string | null;
}

export interface LocalView {
  files: Map<string, LocalFile>;
  /** Keys of every directory found locally. */
  folders: Set<string>;
}

export interface RemoteView {
  filesByPath: Map<string, RemoteFile>;
  filesById: Map<string, RemoteFile>;
  foldersByPath: Map<string, RemoteFolder>;
}

/**
 * The remote tree as lookups instead of maps, for a listing that is not in
 * memory (the two-way store keeps it in SQLite). Same contract as RemoteView:
 * keys are the view key of each display path, at most one file per key, and
 * `files()` yields each file once, in listing order.
 */
export interface RemoteLookup {
  fileById(remoteId: string): RemoteFile | undefined;
  /** fileById(id) !== undefined, without building the file (optional fast path). */
  hasFile?(remoteId: string): boolean;
  fileByPath(key: string): RemoteFile | undefined;
  folderByPath(key: string): RemoteFolder | undefined;
  files(): Iterable<RemoteFile>;
  folders(): Iterable<[string, RemoteFolder]>;
}

/** The map-shaped view as lookups (what tests and small callers build). */
export function lookupFromView(view: RemoteView): RemoteLookup {
  return {
    fileById: (id) => view.filesById.get(id),
    fileByPath: (key) => view.filesByPath.get(key),
    folderByPath: (key) => view.foldersByPath.get(key),
    files: () => view.filesById.values(),
    folders: () => view.foldersByPath.entries(),
  };
}

function isRemoteView(v: RemoteView | RemoteLookup): v is RemoteView {
  return (v as RemoteView).filesById instanceof Map;
}

/** Read-only window over the index (or a plain Map in tests). */
export interface BaseView {
  /** Seconds the server's clock is ahead of this computer's, when known (see PlanInputs.clockSkewS). */
  clockSkewS?: () => number;
  fileByPath(key: string): SyncFileRecord | undefined;
  fileById(remoteId: string): SyncFileRecord | undefined;
  files(): Iterable<SyncFileRecord>;
  folderByPath(key: string): SyncFolderRecord | undefined;
  folders(): Iterable<SyncFolderRecord>;
  /**
   * Base rows with exactly this content hash and size (an index lookup in the
   * engine). Optional: without it the planner falls back to walking files(),
   * which is what plain-Map test views do.
   */
  filesByContent?(contentHash: string, sizeBytes: number): Iterable<SyncFileRecord>;
  /** How many rows files() would yield (a COUNT in the engine). Optional. */
  count?(): number;
}

export interface PlanInputs {
  local: LocalView;
  /**
   * Seconds the server's clock is ahead of this computer's (RemotePoller
   * clockSkewS). Last-write-wins compares the server's updated_at with the
   * local mtime moved into server time; without this a computer whose clock
   * was behind lost every conflict, however new its edit (audit S2).
   */
  clockSkewS?: number;
  /**
   * Null in push modes, which deliberately run without a snapshot fetch: the
   * planner then compares local against base only, which can only produce
   * upload/check/folder work plus the delete-remote ops push-safe filters out.
   */
  remote: RemoteView | RemoteLookup | null;
  base: BaseView;
  conflictStrategy: "last-write-wins" | "keep-both";
  /**
   * True when the local walk could not read everything (permission denied).
   * Suppresses every deletion: a file that only LOOKS absent must never cause
   * data to be removed on either side.
   */
  localScanIncomplete?: boolean;
  /**
   * The key function the callers used to build the views (paths.ts pathKey:
   * NFC, and case-folded where the filesystem folds case). With it, every
   * key the planner derives from a display path (a base record's localPath,
   * a remote file's relPath) is made the same way the view keys were, so a
   * case-only rename on macOS or Windows finds its own file instead of
   * reading as "deleted here, new there". Without it, the older exact-match
   * then lowercase fallback applies (tests that key views by display path).
   */
  keyOf?: (relPath: string) => string;
  /**
   * Push scans: the base rows rename detection proved gone from disk (see
   * rename-candidates.ts). When present, a new file is only ever paired with
   * one of these; a window cannot see the rest of the tree, so "not in this
   * window" says nothing about whether a path still exists.
   */
  confirmedMissing?: ReadonlySet<string>;
  /**
   * Two-way plans: the whole listing's file by id, for rename pairing when
   * `remote` is one window's restricted view. The base row a new local file
   * pairs with is most often outside the window, and its server copy must be
   * seen to be there, at its path and unchanged, before it is moved rather
   * than deleted. Without it the pairing asks `remote`.
   */
  remoteById?: (remoteId: string) => RemoteFile | undefined;
}

// ── Operations ──────────────────────────────────────────────────────

export type PlanOp =
  | { kind: "create-remote-folder"; relPath: string }
  | { kind: "create-local-folder"; relPath: string; remoteFolderId: string }
  | { kind: "upload-new"; relPath: string; sizeBytes: number }
  /** baseRemoteId is the remote file this update targets - usually the base
   *  record's id, or the colliding remote file's id when adopting (case 1b). */
  | { kind: "upload-update"; relPath: string; sizeBytes: number; baseRemoteId: string }
  /** Same size, but another mtime or a row that was never confirmed here: the
   *  executor reads the file and drops or promotes it. */
  | { kind: "check-content"; relPath: string; sizeBytes: number; baseRemoteId: string }
  | { kind: "download-new"; relPath: string; remoteId: string; sizeBytes: number }
  | { kind: "download-update"; relPath: string; remoteId: string; sizeBytes: number }
  | { kind: "delete-remote"; remoteId: string; relPath: string }
  | { kind: "delete-local"; relPath: string; baseRemoteId: string }
  | { kind: "move-local"; fromRelPath: string; toRelPath: string; remoteId: string }
  /** The same bytes at a new local path: move the server copy, send nothing. */
  | { kind: "move-remote"; fromRelPath: string; toRelPath: string; remoteId: string }
  | {
      kind: "conflict";
      relPath: string;
      remoteId: string;
      localMtimeMs: number;
      localSizeBytes: number;
      remoteUpdatedAt: number;
      remoteSizeBytes: number;
      remoteName: string;
    };

// ── Helpers ─────────────────────────────────────────────────────────

/**
 * The single definition of "the bytes on disk are not the bytes we last
 * synced". Every path that could destroy a local file consults this, so the
 * engine has exactly one notion of "locally changed".
 *
 * For an adopted row (isAdoptedNeverSeen) there is no answer: nothing was ever
 * synced here, and an equal size does not make two files the same. The callers
 * ask about that first.
 */
function isLocallyChanged(base: SyncFileRecord, local: LocalFile): boolean {
  return local.mtimeMs !== base.localMtimeMs || local.sizeBytes !== base.localSizeBytes;
}

/**
 * Size and date as recorded, but the file's change time moved: an edit that
 * put the old date back, or only a permission, tag or attribute change. The
 * bytes tell which (check-content), at the cost of one read. Only when both
 * sides know a ctime (audit F6).
 */
function ctimeMoved(base: SyncFileRecord, local: LocalFile): boolean {
  return base.localCtimeMs != null && local.ctimeMs != null && local.ctimeMs !== base.localCtimeMs;
}

/**
 * True for a base row that was adopted from a remote snapshot and has never
 * been confirmed on disk. `localMtimeMs === 0` is the sentinel the adoption
 * writes, unless `onDisk` says a real stat read 0 (a file dated 1970). Such
 * a row records what the SERVER has, not something both sides ever agreed on,
 * so a missing local file is "not downloaded yet", never "deleted". Same
 * rule as deletion-guard.ts's isAdoptedRecord (this module stays a leaf).
 */
function isAdoptedNeverSeen(base: SyncFileRecord): boolean {
  return base.localMtimeMs === 0 && base.onDisk !== true;
}

/**
 * Whether the server's copy differs from the one this row last synced: the
 * single definition, shared by the two-way planner, the reconcile path and
 * the pull plan.
 *
 * The server bumps `current_version` on every write that changes bytes
 * (every UPDATE in apps/api that sets r2_key also sets current_version), and
 * on nothing else. `updated_at` also moves on writes that change no byte: the
 * sync flag this very device sets after each upload (repo-d1/files.ts
 * setSyncFlag), a rename, a move, a restore from the trash. Compared on
 * updated_at, a device fetched its own uploads straight back (audit S1: a
 * 2 GB upload echoed as a 2 GB download, 100,000 files fetched again after
 * being sent, and files recreated at their old paths when the echo landed
 * during a folder rename). So: the size first, then the version, and
 * updated_at only when either side has no version to compare.
 */
export function remoteContentChanged(
  remote: { version?: number | null; sizeBytes: number; updatedAt: number },
  base: { remoteVersion: number; remoteSizeBytes: number; remoteUpdatedAt: number },
): boolean {
  if (remote.sizeBytes !== base.remoteSizeBytes) return true;
  if (remote.version != null && remote.version > 0 && base.remoteVersion > 0) return remote.version !== base.remoteVersion;
  return remote.updatedAt !== base.remoteUpdatedAt;
}

function isRemotelyChanged(base: SyncFileRecord, remote: RemoteFile): boolean {
  return remoteContentChanged(remote, base);
}

function parentOf(relPath: string): string {
  const cut = relPath.lastIndexOf("/");
  return cut === -1 ? "" : relPath.slice(0, cut);
}

function conflictOp(
  relPath: string,
  remoteId: string,
  local: LocalFile,
  remoteName: string,
  remoteUpdatedAt: number,
  remoteSizeBytes: number,
): PlanOp {
  return {
    kind: "conflict",
    relPath,
    remoteId,
    localMtimeMs: local.mtimeMs,
    localSizeBytes: local.sizeBytes,
    remoteUpdatedAt,
    remoteSizeBytes,
    remoteName,
  };
}

// ── The planner ─────────────────────────────────────────────────────

export function plan(inputs: PlanInputs): PlanOp[] {
  return inputs.remote === null ? planPushOnly(inputs) : planThreeWay(inputs);
}

/**
 * Push modes without a remote snapshot: local vs base only.
 *
 * Per-window planning is exactly as correct as whole-tree planning here,
 * because every decision depends only on one (local entry, base entry) pair -
 * there is no cross-file coupling to lose by planning 5,000 files at a time.
 */
function planPushOnly(inputs: PlanInputs): PlanOp[] {
  const { local, base } = inputs;
  const ops: PlanOp[] = [];

  for (const key of local.folders) {
    if (!base.folderByPath(key)) ops.push({ kind: "create-remote-folder", relPath: key });
  }

  // Rename detection. A local file with no base record, carrying a hash that
  // matches a base row whose own path is gone, is the SAME bytes at a new
  // path - so move the server copy instead of uploading it again. Matching
  // only ever happens inside a group of identical (size, hash), which is why
  // the lexicographic pairing below is a deterministic tiebreak rather than a
  // correctness decision: any pairing produces the same final tree, and a
  // "wrong" one costs transfer, never data.
  const movedFrom = new Set<string>();
  const renameTargets = new Map<string, SyncFileRecord>();
  const keyOf = inputs.keyOf ?? ((p: string) => p);
  for (const [key, file] of local.files) {
    if (!file.contentHash || base.fileByPath(key)) continue;
    const candidates: SyncFileRecord[] = [];
    // An index lookup by (hash, size) when the view offers one; walking every
    // base row per candidate made a 2,000-file addition to a large tree cost
    // minutes.
    const pool = base.filesByContent ? base.filesByContent(file.contentHash, file.sizeBytes) : base.files();
    for (const stored of pool) {
      if (stored.contentHash !== file.contentHash) continue;
      if (stored.localSizeBytes !== file.sizeBytes) continue;
      if (movedFrom.has(stored.remoteId)) continue;
      if (local.files.has(keyOf(stored.localPath))) continue; // its old path still exists - a copy, not a move
      if (inputs.confirmedMissing && !inputs.confirmedMissing.has(stored.remoteId)) continue; // not proven gone
      candidates.push(stored);
    }
    if (candidates.length === 0) continue;
    candidates.sort((a, b) => (a.localPath < b.localPath ? -1 : a.localPath > b.localPath ? 1 : 0));
    const match = candidates[0];
    movedFrom.add(match.remoteId);
    renameTargets.set(key, match);
    ops.push({ kind: "move-remote", fromRelPath: match.localPath, toRelPath: file.relPath, remoteId: match.remoteId });
  }

  for (const [key, file] of local.files) {
    if (renameTargets.has(key)) continue; // handled as a move
    const stored = base.fileByPath(key);
    if (!stored) {
      ops.push({ kind: "upload-new", relPath: file.relPath, sizeBytes: file.sizeBytes });
      continue;
    }
    if (file.sizeBytes !== stored.localSizeBytes) {
      ops.push({ kind: "upload-update", relPath: file.relPath, sizeBytes: file.sizeBytes, baseRemoteId: stored.remoteId });
      continue;
    }
    if (isAdoptedNeverSeen(stored) || isLocallyChanged(stored, file) || ctimeMoved(stored, file)) {
      // Same size, different mtime - could be a real edit or just a touched
      // timestamp. Or the same date too but another change time (an edit that
      // put the date back, or a changed attribute). Or the row came from the
      // server's list, and nobody has compared this file with it yet. Only
      // the content can tell, and that is I/O.
      ops.push({ kind: "check-content", relPath: file.relPath, sizeBytes: file.sizeBytes, baseRemoteId: stored.remoteId });
    }
  }

  // Tracked files that are gone locally. Planned even in push-safe (where the
  // mode filter drops them) so the filter itself stays testable.
  if (!inputs.localScanIncomplete) {
    for (const stored of base.files()) {
      if (movedFrom.has(stored.remoteId)) continue; // its bytes live on at a new path
      // Adopted from the listing and never on disk: a download that has not
      // happened, never a deletion (isAdoptedNeverSeen).
      if (isAdoptedNeverSeen(stored)) continue;
      if (!local.files.has(keyOfBaseRecord(stored, local, inputs.keyOf))) {
        ops.push({ kind: "delete-remote", remoteId: stored.remoteId, relPath: stored.localPath });
      }
    }
  }

  return ops;
}

/**
 * A base record's key in the local view. The views are pre-normalized by
 * their builders, and base records store the display path, so this looks the
 * record up the same way the builder keyed it: exact match first, then a
 * case-folded fallback for the case-insensitive filesystems where the two can
 * differ.
 */
function keyOfBaseRecord(stored: SyncFileRecord, local: LocalView, keyOf?: (relPath: string) => string): string {
  if (keyOf) return keyOf(stored.localPath);
  if (local.files.has(stored.localPath)) return stored.localPath;
  const folded = stored.localPath.normalize("NFC").toLowerCase();
  return local.files.has(folded) ? folded : stored.localPath;
}

/** Full three-way reconciliation (two-way and pull modes). */
function planThreeWay(inputs: PlanInputs): PlanOp[] {
  const { local, base, conflictStrategy, keyOf } = inputs;
  const remote: RemoteLookup = isRemoteView(inputs.remote!) ? lookupFromView(inputs.remote!) : inputs.remote!;
  const ops: PlanOp[] = [];
  const suppressDeletes = inputs.localScanIncomplete === true;
  /** A display path's key in the views. */
  const viewKey = (relPath: string): string => (keyOf ? keyOf(relPath) : relPath);
  const baseKey = (stored: SyncFileRecord): string => keyOfBaseRecord(stored, local, keyOf);

  // ── Folders ──
  for (const [key, folder] of remote.folders()) {
    if (!local.folders.has(key)) {
      ops.push({ kind: "create-local-folder", relPath: folder.relPath, remoteFolderId: folder.remoteId });
    }
  }
  for (const key of local.folders) {
    if (!remote.folderByPath(key) && !base.folderByPath(key)) {
      ops.push({ kind: "create-remote-folder", relPath: key });
    }
  }

  // ── Files, keyed by remote id ∪ base ids ──
  // Remote ids first in listing order, then base ids the remote side does not
  // have, in base order: the order a Set of both used to iterate in, without
  // holding every id of both trees in memory at once.
  const handledKeys = new Set<string>();

  // ── Renames: the same bytes at a new local path (audit F2/F20/F23) ──
  // A local file with no row and no server file at its key, carrying a hash
  // that matches a row whose own path is gone from disk, is a tracked file
  // that moved. The server copy is moved too, instead of being deleted and
  // the bytes sent again. Only when the server copy is still where the row
  // says and unchanged: a copy that moved on, or was moved there as well,
  // goes through the ordinary cases. Same pairing rule as planPushOnly:
  // deterministic within a group of identical (size, hash), and a "wrong"
  // pairing costs transfer, never data.
  const movedFrom = new Set<string>();
  const remoteOf = inputs.remoteById ?? ((id: string): RemoteFile | undefined => remote.fileById(id));
  for (const [key, file] of local.files) {
    if (!file.contentHash || base.fileByPath(key) || remote.fileByPath(key)) continue;
    const candidates: SyncFileRecord[] = [];
    const pool = base.filesByContent ? base.filesByContent(file.contentHash, file.sizeBytes) : base.files();
    for (const stored of pool) {
      if (stored.contentHash !== file.contentHash || stored.localSizeBytes !== file.sizeBytes) continue;
      if (movedFrom.has(stored.remoteId) || isAdoptedNeverSeen(stored)) continue;
      if (local.files.has(baseKey(stored))) continue; // its old path still exists - a copy, not a move
      if (inputs.confirmedMissing && !inputs.confirmedMissing.has(stored.remoteId)) continue; // not proven gone
      const there = remoteOf(stored.remoteId);
      if (!there || viewKey(there.relPath) !== baseKey(stored) || isRemotelyChanged(stored, there)) continue;
      candidates.push(stored);
    }
    if (candidates.length === 0) continue;
    candidates.sort((a, b) => (a.localPath < b.localPath ? -1 : a.localPath > b.localPath ? 1 : 0));
    const match = candidates[0];
    movedFrom.add(match.remoteId);
    handledKeys.add(key);
    ops.push({ kind: "move-remote", fromRelPath: match.localPath, toRelPath: file.relPath, remoteId: match.remoteId });
  }

  function* allIds(): Iterable<[string, RemoteFile | undefined]> {
    for (const f of remote.files()) yield [f.remoteId, f];
    for (const stored of base.files()) {
      const inRemote = remote.hasFile ? remote.hasFile(stored.remoteId) : remote.fileById(stored.remoteId) !== undefined;
      if (!inRemote) yield [stored.remoteId, undefined];
    }
  }

  for (const [remoteId, remoteFile] of allIds()) {
    const stored = base.fileById(remoteId);
    if (movedFrom.has(remoteId)) {
      if (stored) handledKeys.add(baseKey(stored)); // the move above is this id's whole plan
      continue;
    }
    const key = remoteFile ? viewKey(remoteFile.relPath) : stored ? baseKey(stored) : undefined;
    if (!key) continue;
    const localFile = local.files.get(key) ?? (stored ? local.files.get(baseKey(stored)) : undefined);
    // A deleted id must not act on a path now owned by a different live id.
    // That replacement is reconciled separately without shared history.
    if (!remoteFile && stored) {
      const replacement = remote.fileByPath(baseKey(stored));
      if (replacement && replacement.remoteId !== remoteId) continue;
    }
    if (localFile) handledKeys.add(key);
    if (stored) handledKeys.add(baseKey(stored));

    // 1. Remote only → download it.
    if (remoteFile && !stored && !localFile) {
      ops.push({ kind: "download-new", relPath: remoteFile.relPath, remoteId, sizeBytes: remoteFile.sizeBytes });
      continue;
    }

    // 1b. Present on BOTH sides with no shared history. There is no common
    // ancestor to diff against, so nothing can prove which copy is "right".
    // Found by the property harness (seed 3): the old reconciler had no case
    // for this and silently emitted nothing, so the two copies stayed
    // different forever - the user saw one file on the desktop and another on
    // the web, with sync reporting success. It happens whenever the same path
    // is created independently on both sides, and after any event that loses
    // the base tree (a failed state migration, a reinstall).
    // Pre-populated rows contain server metadata, not a confirmed ancestor.
    // Equal sizes alone cannot establish agreement with an independent file.
    if (remoteFile && (!stored || isAdoptedNeverSeen(stored)) && localFile) {
      if (conflictStrategy === "last-write-wins") {
        if (remoteFile.updatedAt > localFile.mtimeMs / 1000) {
          ops.push({ kind: "download-update", relPath: remoteFile.relPath, remoteId, sizeBytes: remoteFile.sizeBytes });
        } else {
          ops.push({ kind: "upload-update", relPath: localFile.relPath, sizeBytes: localFile.sizeBytes, baseRemoteId: remoteId });
        }
      } else {
        // keep-both refuses to pick for the user: surface it and touch nothing.
        ops.push(conflictOp(localFile.relPath, remoteId, localFile, remoteFile.name, remoteFile.updatedAt, remoteFile.sizeBytes));
      }
      continue;
    }

    // 2. Local only (with no base record) → upload it.
    if (!remoteFile && !stored && localFile) {
      ops.push({ kind: "upload-new", relPath: localFile.relPath, sizeBytes: localFile.sizeBytes });
      continue;
    }

    // 3. Deleted locally, still on the server.
    if (remoteFile && stored && !localFile) {
      if (isAdoptedNeverSeen(stored)) {
        // Not a deletion: this row was adopted from a remote snapshot on a
        // fresh pair (prePopulateStateFromRemote) and the file has never been
        // on disk at all, so its absence is the download that has not happened
        // yet. Reading it as a deletion planned delete-remote against every
        // file the user had in the cloud - the deletion guard withheld those
        // it could see (and the reconciler turned them into the conflicts that
        // keep-both then "resolved" by renaming), but the guard only fires
        // above half of a tracked set larger than ten, so any pair where the
        // user already held most of the folder locally deleted the rest.
        ops.push({ kind: "download-new", relPath: remoteFile.relPath, remoteId, sizeBytes: remoteFile.sizeBytes });
      } else if (isRemotelyChanged(stored, remoteFile)) {
        // The server copy moved on since we last synced, so the local
        // deletion is not the whole story - take the newer bytes rather than
        // destroying them.
        ops.push({ kind: "download-new", relPath: remoteFile.relPath, remoteId, sizeBytes: remoteFile.sizeBytes });
      } else if (!suppressDeletes) {
        ops.push({ kind: "delete-remote", remoteId, relPath: stored.localPath });
      }
      continue;
    }

    // 4. Deleted on the server, still local.
    if (!remoteFile && stored && localFile) {
      if (isAdoptedNeverSeen(stored) || isLocallyChanged(stored, localFile)) {
        const parentKey = parentOf(localFile.relPath);
        const parentGone = parentKey !== "" && !remote.folderByPath(viewKey(parentKey));
        if (parentGone) {
          // The file AND its folder both vanished from the snapshot. That is
          // also what the server does when access is withdrawn, and it is
          // indistinguishable from a real deletion - re-uploading would
          // recreate the file stripped of whatever protection removed it.
          // Raise it instead of writing to either side.
          ops.push(conflictOp(localFile.relPath, stored.remoteId, localFile, stored.remoteName, stored.remoteUpdatedAt, stored.remoteSizeBytes));
        } else {
          ops.push({ kind: "upload-new", relPath: localFile.relPath, sizeBytes: localFile.sizeBytes });
        }
      } else if (!suppressDeletes) {
        ops.push({ kind: "delete-local", relPath: stored.localPath, baseRemoteId: stored.remoteId });
      }
      continue;
    }

    // 4.5. Same file, new remote path → mirror the move locally.
    if (remoteFile && stored && stored.localPath !== remoteFile.relPath) {
      ops.push({ kind: "move-local", fromRelPath: stored.localPath, toRelPath: remoteFile.relPath, remoteId });
      continue;
    }

    // 5. Present everywhere → compare both sides against the base.
    if (remoteFile && stored && localFile) {
      const remoteChanged = isRemotelyChanged(stored, remoteFile);
      const localChanged = isLocallyChanged(stored, localFile);
      if (!remoteChanged && !localChanged) {
        // Size and date as recorded, but the change time moved: an edit that
        // put the date back is caught by the bytes (audit F6). A row without
        // a hash is left as unchanged, as before.
        if (ctimeMoved(stored, localFile) && stored.contentHash) {
          ops.push({ kind: "check-content", relPath: localFile.relPath, sizeBytes: localFile.sizeBytes, baseRemoteId: stored.remoteId });
          continue;
        }
        // Same key, same bytes, different spelling: a case-only rename made
        // on this (case-folding) disk. Mirror it on the server, which keeps
        // names as typed. Only when the server still has the old spelling;
        // a rename made there is case 4.5's move-local.
        if (keyOf && localFile.relPath !== stored.localPath && remoteFile.relPath === stored.localPath) {
          ops.push({ kind: "move-remote", fromRelPath: stored.localPath, toRelPath: localFile.relPath, remoteId });
        }
        continue;
      }

      if (remoteChanged && !localChanged) {
        ops.push({ kind: "download-update", relPath: remoteFile.relPath, remoteId, sizeBytes: remoteFile.sizeBytes });
      } else if (!remoteChanged && localChanged) {
        // A new date with the same size is often no edit at all: a photo
        // manager touching the parent, `cp -p`, an archive extraction, a
        // restore. When the base row knows the bytes, the executor hashes
        // first and uploads only when they differ (audit F21; the push
        // planner has done this all along, above). A size change is an edit.
        if (localFile.sizeBytes === stored.localSizeBytes && stored.contentHash) {
          ops.push({ kind: "check-content", relPath: localFile.relPath, sizeBytes: localFile.sizeBytes, baseRemoteId: stored.remoteId });
        } else {
          ops.push({ kind: "upload-update", relPath: localFile.relPath, sizeBytes: localFile.sizeBytes, baseRemoteId: stored.remoteId });
        }
      } else if (conflictStrategy === "last-write-wins") {
        // updatedAt is seconds, mtimeMs is milliseconds; both in server time.
        if (remoteFile.updatedAt > localFile.mtimeMs / 1000 + (inputs.clockSkewS ?? 0)) {
          ops.push({ kind: "download-update", relPath: remoteFile.relPath, remoteId, sizeBytes: remoteFile.sizeBytes });
        } else {
          ops.push({ kind: "upload-update", relPath: localFile.relPath, sizeBytes: localFile.sizeBytes, baseRemoteId: stored.remoteId });
        }
      } else {
        ops.push(conflictOp(localFile.relPath, remoteId, localFile, remoteFile.name, remoteFile.updatedAt, remoteFile.sizeBytes));
      }
      continue;
    }

    // 6. Gone from both sides: nothing to do. The caller prunes the record.
  }

  // Brand-new local files have neither a remote id nor a base record, so the
  // id-keyed loop above never visits them.
  for (const [key, file] of local.files) {
    if (handledKeys.has(key)) continue;
    if (remote.fileByPath(key) || base.fileByPath(key)) continue;
    ops.push({ kind: "upload-new", relPath: file.relPath, sizeBytes: file.sizeBytes });
  }

  return ops;
}

// ── Mode filters ────────────────────────────────────────────────────

const UPLOAD_KINDS = new Set(["upload-new", "upload-update", "check-content", "create-remote-folder", "move-remote"]);
const DOWNLOAD_KINDS = new Set(["download-new", "download-update", "create-local-folder", "move-local"]);

/**
 * Sync modes are filters over one plan, not separate code paths.
 *
 *   two-way    everything
 *   push       uploads + remote deletions
 *   push-safe  uploads only, never deletes on the server
 *   pull       downloads + local deletions
 *   pull-safe  downloads only, never deletes locally
 *
 * One-directional modes keep `conflict` ops: they never resolve a conflict by
 * destroying something, but the user still needs to be told.
 */
export function filterOpsForMode(ops: PlanOp[], mode: SyncMode): PlanOp[] {
  if (mode === "two-way") return ops;
  return ops.filter((op) => {
    if (op.kind === "conflict") return true;
    switch (mode) {
      case "push":
        return UPLOAD_KINDS.has(op.kind) || op.kind === "delete-remote";
      case "push-safe":
        return UPLOAD_KINDS.has(op.kind);
      case "pull":
        return DOWNLOAD_KINDS.has(op.kind) || op.kind === "delete-local";
      case "pull-safe":
        return DOWNLOAD_KINDS.has(op.kind);
      default:
        return true;
    }
  });
}
