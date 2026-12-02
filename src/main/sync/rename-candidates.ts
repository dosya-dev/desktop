/**
 * Rename detection for the push scan: which new files in a window might be
 * a tracked file that moved, and which tracked files are proven gone.
 *
 * A rename looks like "a new local file appeared" plus "a tracked file went
 * missing". Confirming one takes the new file's content hash (I/O), so the
 * set that gets hashed has to stay tiny, and "missing" has to be TRUE: the
 * old check called a size twin missing whenever its path was outside the
 * current 5,000-file window, which is nearly always, so almost every new file
 * was hashed and handed to a planner that then walked the whole base tree per
 * candidate. On a 50,000-file tree, adding 2,000 files cost minutes of CPU.
 *
 * Now:
 *  - only base rows that carry a hash are considered (nothing else can
 *    prove identity), found through files_by_size;
 *  - a row is "missing" only when its path is absent from the window AND
 *    absent on disk (the caller's `exists`, memoized per scan);
 *  - the caller memoizes `exists` for the whole scan, so each tracked file
 *    is stat'd at most once per scan however many windows ask: at worst one
 *    extra stat per tracked file, the same order as the walk itself, and
 *    only when new files with size twins appear;
 *  - a size shared by more than `maxRowsPerSize` hashed rows is skipped as a
 *    safety cap on one query's result; a missed rename costs one upload,
 *    never data;
 *  - files below `minSize` are not worth a move (re-uploading is as cheap).
 *
 * The confirmed-missing ids go to the planner (PlanInputs.confirmedMissing),
 * which only pairs a new file with one of those.
 *
 * Leaf module, explicit types, no parameter properties: `node --test` and
 * scripts/perf-rig.ts load it directly.
 */

import type { LocalFile } from "./planner";
import type { SyncFileRecord } from "./types";

export interface RenameIndex {
  getFileByPath(pairId: string, relPath: string): SyncFileRecord | undefined;
  findHashedFilesBySize(pairId: string, sizeBytes: number, limit: number): SyncFileRecord[];
}

export interface RenameProbe {
  /** Whether a tracked file's old path still exists on disk. */
  exists(relPath: string): Promise<boolean>;
  /** Content hash of a local file, or undefined when it cannot be read. */
  hash(relPath: string): Promise<string | undefined>;
}

export interface RenameOptions {
  concurrency: number;
  /** Below this a move saves nothing worth the hash. */
  minSize?: number;
  /** Hashed rows of one size above which the size is not matched at all. */
  maxRowsPerSize?: number;
  shouldStop?: () => boolean;
  /** Map key of a display path in `files` (pathKey); identity by default. */
  keyOf?: (relPath: string) => string;
}

export const RENAME_MIN_SIZE = 4096;
export const RENAME_MAX_ROWS_PER_SIZE = 4096;

export interface RenameResult {
  /** Base rows proven gone from disk, by remote id. */
  confirmedMissing: Set<string>;
  /** Files hashed for the planner. */
  hashed: number;
}

export async function markRenameCandidates(
  idx: RenameIndex,
  pairId: string,
  files: Map<string, LocalFile>,
  probe: RenameProbe,
  opts: RenameOptions,
): Promise<RenameResult> {
  const minSize = opts.minSize ?? RENAME_MIN_SIZE;
  const maxRows = opts.maxRowsPerSize ?? RENAME_MAX_ROWS_PER_SIZE;
  const keyOf = opts.keyOf ?? ((p: string) => p);
  const stop = opts.shouldStop ?? (() => false);
  const confirmedMissing = new Set<string>();

  // Untracked files, grouped by size: one index query per distinct size.
  const bySize = new Map<number, LocalFile[]>();
  for (const [key, file] of files) {
    if (file.sizeBytes < minSize) continue;
    if (idx.getFileByPath(pairId, key)) continue; // already tracked here
    const group = bySize.get(file.sizeBytes);
    if (group) group.push(file);
    else bySize.set(file.sizeBytes, [file]);
  }
  if (bySize.size === 0) return { confirmedMissing, hashed: 0 };

  const candidates: LocalFile[] = [];
  for (const [size, group] of bySize) {
    if (stop()) break;
    const rows = idx.findHashedFilesBySize(pairId, size, maxRows + 1);
    if (rows.length === 0 || rows.length > maxRows) continue;
    let anyMissing = false;
    for (const row of rows) {
      if (files.has(keyOf(row.localPath))) continue; // still here, in this window
      if (await probe.exists(row.localPath)) continue; // still on disk elsewhere
      confirmedMissing.add(row.remoteId);
      anyMissing = true;
    }
    if (anyMissing) candidates.push(...group);
  }

  let next = 0;
  let hashed = 0;
  const worker = async (): Promise<void> => {
    while (next < candidates.length && !stop()) {
      const file = candidates[next++];
      const h = await probe.hash(file.relPath);
      if (h) { file.contentHash = h; hashed++; }
    }
  };
  const width = Math.max(1, Math.min(Math.floor(opts.concurrency) || 1, candidates.length));
  await Promise.all(Array.from({ length: width }, () => worker()));
  return { confirmedMissing, hashed };
}

// ── Walk-generation rename detection (push scans of a whole tree) ──
//
// The per-window function above has to prove "missing" with a stat per size
// twin, memoized for the scan: 187k stats and a 187k-entry memo for 2,000 new
// files at 200k tracked. A full walk already visits every path, so it stamps
// each tracked row it finds (SyncIndex.stampScanGen) and holds the windows'
// rename candidates back. When the walk ends COMPLETE, a row that is not
// stamped is not at its path; pairing needs one indexed query per candidate
// size and per candidate hash, and a stat only for the few rows whose
// (size, hash) actually match a new file (the same ENOENT-only rule, so a
// tracked file the walk skipped - excluded, unreadable, a symlink - is still
// present, never "moved"). An incomplete walk proves nothing about unseen
// rows: the caller falls back to markRenameCandidates over the held files.

export interface CandidateIndex {
  getFileByPath(pairId: string, relPath: string): SyncFileRecord | undefined;
  countHashedFilesBySize(pairId: string, sizeBytes: number, limit: number): number;
}

/**
 * The keys of a window's files that could be renames: untracked, at least
 * `minSize`, with between 1 and `maxRowsPerSize` hashed rows of their size.
 * Exactly the set markRenameCandidates would consider, before its stats.
 */
export function selectRenameCandidates(
  idx: CandidateIndex,
  pairId: string,
  files: Map<string, LocalFile>,
  opts: {
    minSize?: number;
    maxRowsPerSize?: number;
    /** Per-scan answers by size, so each size is counted once per walk. */
    sizeMemo?: Map<number, boolean>;
  } = {},
): string[] {
  const minSize = opts.minSize ?? RENAME_MIN_SIZE;
  const maxRows = opts.maxRowsPerSize ?? RENAME_MAX_ROWS_PER_SIZE;
  const sizeOk = opts.sizeMemo ?? new Map<number, boolean>();
  const out: string[] = [];
  for (const [key, file] of files) {
    if (file.sizeBytes < minSize) continue;
    if (idx.getFileByPath(pairId, key)) continue;
    let ok = sizeOk.get(file.sizeBytes);
    if (ok === undefined) {
      const n = idx.countHashedFilesBySize(pairId, file.sizeBytes, maxRows + 1);
      ok = n > 0 && n <= maxRows;
      sizeOk.set(file.sizeBytes, ok);
    }
    if (ok) out.push(key);
  }
  return out;
}

export interface WalkRenameIndex {
  countUnseenHashedFilesBySize(pairId: string, sizeBytes: number, gen: number, limit: number): number;
  findUnseenFilesByContent(pairId: string, contentHash: string, sizeBytes: number, gen: number): SyncFileRecord[];
}

export interface WalkRenameResult extends RenameResult {
  /** Old paths stat'd to confirm a match is really gone. */
  probes: number;
}

/**
 * Pair a COMPLETE walk's held candidates with the rows it did not see.
 * Hashes the candidates whose size has unseen hashed rows, then confirms each
 * unseen row with a matching (size, hash) is absent from disk. The planner
 * does the pairing itself (PlanInputs.confirmedMissing), with its own
 * deterministic tie-break.
 */
export async function pairRenamesAfterWalk(
  idx: WalkRenameIndex,
  pairId: string,
  files: Map<string, LocalFile>,
  gen: number,
  probe: RenameProbe,
  opts: RenameOptions,
): Promise<WalkRenameResult> {
  const minSize = opts.minSize ?? RENAME_MIN_SIZE;
  const keyOf = opts.keyOf ?? ((p: string) => p);
  const stop = opts.shouldStop ?? (() => false);
  const confirmedMissing = new Set<string>();

  const bySize = new Map<number, LocalFile[]>();
  for (const file of files.values()) {
    if (file.sizeBytes < minSize) continue;
    const group = bySize.get(file.sizeBytes);
    if (group) group.push(file);
    else bySize.set(file.sizeBytes, [file]);
  }
  const candidates: LocalFile[] = [];
  for (const [size, group] of bySize) {
    if (stop()) break;
    if (idx.countUnseenHashedFilesBySize(pairId, size, gen, 1) > 0) candidates.push(...group);
  }

  let next = 0;
  let hashed = 0;
  const worker = async (): Promise<void> => {
    while (next < candidates.length && !stop()) {
      const file = candidates[next++];
      const h = await probe.hash(file.relPath);
      if (h) { file.contentHash = h; hashed++; }
    }
  };
  const width = Math.max(1, Math.min(Math.floor(opts.concurrency) || 1, candidates.length));
  await Promise.all(Array.from({ length: width }, () => worker()));

  let probes = 0;
  const decided = new Set<string>();
  for (const file of candidates) {
    if (stop()) break;
    if (!file.contentHash) continue;
    for (const row of idx.findUnseenFilesByContent(pairId, file.contentHash, file.sizeBytes, gen)) {
      if (decided.has(row.remoteId)) continue;
      decided.add(row.remoteId);
      if (files.has(keyOf(row.localPath))) continue; // its path is a candidate here: present
      probes++;
      if (await probe.exists(row.localPath)) continue; // skipped by the walk, still on disk
      confirmedMissing.add(row.remoteId);
    }
  }
  return { confirmedMissing, hashed, probes };
}
