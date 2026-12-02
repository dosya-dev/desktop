/**
 * Performance rig for the sync index and planner.
 *
 * The 2026-08-20 stress test is the reason this exists: nobody had ever run
 * the engine against a tree the size of the one that killed it, so the first
 * measurement of its memory behaviour was a user losing twelve hours of sync.
 * This makes that measurement cheap and repeatable.
 *
 * It drives the REAL SyncIndex, the REAL planner and the REAL rename
 * detection (rename-candidates.ts) - no mocks in the parts being measured -
 * over a synthetic tree, and prints the numbers from spec section 1.6, plus
 * CPU time (user + system) per phase, which stays honest on a busy machine
 * where wall time does not. Scenarios after the cold pass: a no-op rescan, a
 * scan that finds 2,000 new files with size twins in the index, and one that
 * finds 500 renamed files. It deliberately does NOT transfer bytes: the network path is
 * separately covered, and what is under test here is whether planning and
 * bookkeeping stay bounded as the tree grows.
 *
 * Run it (from apps/desktop):
 *   npm run perf:sync -- [files] [folders]
 *
 * Defaults to 500,000 files in 30,000 folders. Start smaller (50000 3000) to
 * check the rig itself; the full run takes several minutes and about 1 GB of
 * scratch disk for the database.
 *
 * Electron-free by construction so it runs under plain node.
 */

import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { SyncIndex, indexPathKey } from "../src/main/sync/index-db.ts";
import { plan, filterOpsForMode, type BaseView, type LocalFile, type LocalView } from "../src/main/sync/planner.ts";
import type { SyncFileRecord } from "../src/main/sync/types.ts";
import { pairRenamesAfterWalk, selectRenameCandidates, RENAME_MIN_SIZE } from "../src/main/sync/rename-candidates.ts";

/**
 * Arguments: `[files] [folders]` for the push scenario, or `twoway [files]`.
 * Runners differ in what they leave in process.argv (node keeps the script
 * path at [1], vite-node can put it at [2]), so positionals are what is left
 * after the script path, "--" and flags. A mode or count that does not parse
 * exits non-zero: a rig that silently measures the wrong thing (push with
 * NaN files) is worse than none.
 */
function parseArgs(argv: string[]): { mode: "push" | "twoway" | "pull"; files: number; folders: number } {
  const fail = (why: string): never => {
    console.error(`perf-rig: ${why}\nusage: perf-rig.ts [files] [folders] | perf-rig.ts twoway [files] [--memory] | perf-rig.ts pull [files] [--memory]`);
    process.exit(2);
  };
  const positional = argv.slice(2).filter((a) => a !== "--" && !a.startsWith("--") && !/perf-rig\.ts$/.test(a));
  const count = (raw: string | undefined, fallback: number, what: string): number => {
    if (raw === undefined) return fallback;
    if (!/^\d+$/.test(raw) || Number(raw) <= 0) fail(`${what} must be a positive whole number, got "${raw}"`);
    return Number(raw);
  };
  if (positional[0] === "twoway" || positional[0] === "pull") {
    if (positional.length > 2) fail(`unexpected arguments: ${positional.slice(2).join(" ")}`);
    return { mode: positional[0], files: count(positional[1], 50_000, "files"), folders: 0 };
  }
  if (positional[0] !== undefined && !/^\d+$/.test(positional[0])) fail(`unknown mode "${positional[0]}"`);
  if (positional.length > 2) fail(`unexpected arguments: ${positional.slice(2).join(" ")}`);
  return { mode: "push", files: count(positional[0], 500_000, "files"), folders: count(positional[1], 30_000, "folders") };
}
const ARGS = parseArgs(process.argv);
/** Labels the rig's phases for an instrumented run (a no-op otherwise). */
const phase = (name: string): void => { (globalThis as { __phase?: (p: string) => void }).__phase?.(name); };
console.log(`perf-rig: ${ARGS.mode}, ${ARGS.files.toLocaleString()} files${ARGS.mode === "push" ? `, ${ARGS.folders.toLocaleString()} folders` : ""}`);
const FILES = ARGS.mode === "push" ? ARGS.files : 0;
const FOLDERS = ARGS.folders;
const WINDOW = 5_000;

/** Deterministic sizes: log-normal-ish, 1 KB to 10 MB, no RNG dependency. */
function sizeFor(i: number): number {
  const bucket = i % 100;
  if (bucket < 70) return 1_024 + (i % 64) * 512;          // small: 1 KB - 33 KB
  if (bucket < 95) return 256 * 1_024 + (i % 32) * 8_192;  // medium: ~256 KB
  return 4 * 1_024 * 1_024 + (i % 8) * 512 * 1_024;        // large: 4 - 8 MB
}

function relPathFor(i: number): string {
  const folder = i % FOLDERS;
  return `d${folder % 100}/d${folder}/file${i}.bin`;
}

function mb(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(0)} MB`;
}

function peakTracker(): { sample: () => void; peak: () => number; heapPeak: () => number } {
  let peak = 0;
  let heap = 0;
  return {
    sample: () => {
      const m = process.memoryUsage();
      peak = Math.max(peak, m.rss);
      heap = Math.max(heap, m.heapUsed);
    },
    peak: () => peak,
    heapPeak: () => heap,
  };
}

function baseViewFor(db: SyncIndex, pairId: string): BaseView {
  return {
    fileByPath: (key) => db.getFileByPath(pairId, key),
    fileById: (id) => db.getFileById(pairId, id),
    files: () => db.iterFiles(pairId),
    folderByPath: (key) => db.getFolder(pairId, key),
    folders: () => db.iterFolders(pairId),
    filesByContent: (hash, size) => db.findFilesByContentHash(pairId, hash, size),
    count: () => db.countFiles(pairId),
  };
}

function windowOf(start: number, count: number): LocalView {
  const files = new Map<string, LocalFile>();
  for (let i = start; i < start + count && i < FILES; i++) {
    const relPath = relPathFor(i);
    files.set(relPath, { relPath, sizeBytes: sizeFor(i), mtimeMs: 1_700_000_000_000 + i });
  }
  return { files, folders: new Set<string>() };
}

/** CPU time (user + system) since `from`, in seconds. Wall time alone lies on a loaded machine. */
function cpuSince(from: NodeJS.CpuUsage): string {
  const d = process.cpuUsage(from);
  return `${((d.user + d.system) / 1e6).toFixed(1)}s cpu`;
}

/** Deterministic stand-in for a file's content hash. Renamed files keep theirs. */
const hashOf = (i: number): string => `h${i.toString(16).padStart(8, "0")}`;

async function main(): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "dosya-perf-"));
  const db = SyncIndex.open(join(dir, "index.db"));
  const pairId = "perf";
  const mem = peakTracker();
  const t0 = Date.now();
  const cpu0 = process.cpuUsage();

  console.log(`Tree: ${FILES.toLocaleString()} files in ${FOLDERS.toLocaleString()} folders, window ${WINDOW.toLocaleString()}\n`);

  // ── Phase 1: cold plan + record, one window at a time ──
  // A first sync: the index is empty when the scan starts, so rename
  // detection has nothing to match and is not run (the engine skips it too).
  let planned = 0;
  phase("cold");
  const coldStart = Date.now();
  const coldCpu = process.cpuUsage();
  for (let start = 0; start < FILES; start += WINDOW) {
    const local = windowOf(start, WINDOW);
    const ops = filterOpsForMode(
      plan({ local, remote: null, base: baseViewFor(db, pairId), conflictStrategy: "last-write-wins", localScanIncomplete: true }),
      "push-safe",
    );
    planned += ops.length;
    // Stand in for the executors: record every planned upload as synced,
    // with a content hash as a real upload now records.
    db.transaction(() => {
      for (const op of ops) {
        if (op.kind !== "upload-new" && op.kind !== "upload-update") continue;
        const i = Number(op.relPath.slice(op.relPath.lastIndexOf("file") + 4, -4));
        const record: SyncFileRecord = {
          remoteId: `r_${op.relPath}`, remoteName: op.relPath.split("/").pop()!, remoteFolderId: null,
          remoteSizeBytes: op.sizeBytes, remoteUpdatedAt: 1_700_000_000, remoteVersion: 1,
          localPath: op.relPath, localSizeBytes: op.sizeBytes,
          localMtimeMs: local.files.get(op.relPath)!.mtimeMs, syncedAt: 1_700_000_000,
          contentHash: hashOf(i),
        };
        db.upsertFile(pairId, record);
      }
    });
    mem.sample();
    if ((start / WINDOW) % 20 === 0 && start > 0) {
      process.stdout.write(`  planned ${start.toLocaleString()} / ${FILES.toLocaleString()}  rss ${mb(process.memoryUsage().rss)}\r`);
    }
  }
  const coldMs = Date.now() - coldStart;
  console.log(`\nCold pass:      ${(coldMs / 1000).toFixed(1)}s, ${cpuSince(coldCpu)}, ${planned.toLocaleString()} ops planned, indexed ${db.countFiles(pairId).toLocaleString()}`);

  // ── Phase 2: no-op rescan of a converged tree, rename detection ON ──
  // (spec target <= 90s, 0 ops)
  newScan(db, pairId);
  phase("noop");
  const rescanStart = Date.now();
  const rescanCpu = process.cpuUsage();
  let rescanOps = 0;
  let rescanHashed = 0;
  for (let start = 0; start < FILES; start += WINDOW) {
    const local = windowOf(start, WINDOW);
    const rows = holdCandidates(db, pairId, local);
    const ops = filterOpsForMode(
      plan({ local, remote: null, base: withRows(baseViewFor(db, pairId), rows), conflictStrategy: "last-write-wins", localScanIncomplete: true, confirmedMissing: new Set() }),
      "push-safe",
    );
    rescanOps += ops.length;
    mem.sample();
  }
  {
    const end = await endOfWalk(db, pairId, () => undefined);
    rescanOps += end.ops.length;
    rescanHashed += end.hashed;
  }
  const rescanMs = Date.now() - rescanStart;
  console.log(`No-op rescan:   ${(rescanMs / 1000).toFixed(1)}s, ${cpuSince(rescanCpu)}, ${rescanOps} ops, ${rescanHashed} hashed   ${rescanOps === 0 ? "PASS" : "FAIL - a converged tree must plan nothing"}`);
  console.log(`                target <= 90s   ${rescanMs <= 90_000 ? "PASS" : "FAIL"}`);

  // ── Phase 2b: 2,000 new files land in the tree ──
  // Sizes come from the same distribution, so every one of them has size
  // twins in the index - the case that made rename detection quadratic.
  const ADDED = 2_000;
  newScan(db, pairId);
  phase("add2k");
  const addStart = Date.now();
  const addCpu = process.cpuUsage();
  let addOps = 0;
  let addMoves = 0;
  let addHashed = 0;
  for (let start = 0; start < FILES; start += WINDOW) {
    const local = windowOf(start, WINDOW);
    // Spread the additions over the windows, as a real tree would.
    const share = Math.ceil(ADDED / Math.ceil(FILES / WINDOW));
    for (let k = 0; k < share && addOps + k < ADDED; k++) {
      const i = FILES + start / WINDOW * share + k;
      const relPath = `new/d${i % 50}/added${i}.bin`;
      local.files.set(relPath, { relPath, sizeBytes: sizeFor(i), mtimeMs: 1_800_000_000_000 + i });
    }
    const rows = holdCandidates(db, pairId, local);
    const ops = filterOpsForMode(
      plan({ local, remote: null, base: withRows(baseViewFor(db, pairId), rows), conflictStrategy: "last-write-wins", localScanIncomplete: true, confirmedMissing: new Set() }),
      "push-safe",
    );
    addOps += ops.filter((o) => o.kind === "upload-new").length;
    addMoves += ops.filter((o) => o.kind === "move-remote").length;
    mem.sample();
  }
  {
    const end = await endOfWalk(db, pairId, (rel) => (rel.startsWith("new/") ? `n_${rel}` : undefined));
    addOps += end.ops.filter((o) => o.kind === "upload-new").length;
    addMoves += end.ops.filter((o) => o.kind === "move-remote").length;
    addHashed += end.hashed;
    mem.sample();
  }
  const addMs = Date.now() - addStart;
  console.log(`Add ${ADDED.toLocaleString()} new:  ${(addMs / 1000).toFixed(1)}s, ${cpuSince(addCpu)}, ${addOps} uploads, ${addMoves} false moves, ${addHashed} hashed, ${existsProbes} stats   ${addOps === ADDED && addMoves === 0 ? "PASS" : "FAIL"}`);

  // ── Phase 2c: 500 files renamed (same bytes, new path, old path gone) ──
  const RENAMED = 500;
  const renamedFrom = new Set<number>();
  for (let k = 0; k < RENAMED; k++) renamedFrom.add((k * 97) % FILES);
  newScan(db, pairId);
  phase("ren500");
  const renStart = Date.now();
  const renCpu = process.cpuUsage();
  let renMoves = 0;
  let renUploads = 0;
  for (let start = 0; start < FILES; start += WINDOW) {
    const local = windowOf(start, WINDOW);
    for (let i = start; i < start + WINDOW && i < FILES; i++) {
      if (!renamedFrom.has(i)) continue;
      const old = relPathFor(i);
      const f = local.files.get(old)!;
      local.files.delete(old);
      const relPath = `moved/${i}.bin`;
      local.files.set(relPath, { relPath, sizeBytes: f.sizeBytes, mtimeMs: f.mtimeMs });
    }
    const rows = holdCandidates(db, pairId, local);
    const ops = filterOpsForMode(
      plan({ local, remote: null, base: withRows(baseViewFor(db, pairId), rows), conflictStrategy: "last-write-wins", localScanIncomplete: true, confirmedMissing: new Set() }),
      "push-safe",
    );
    renMoves += ops.filter((o) => o.kind === "move-remote").length;
    renUploads += ops.filter((o) => o.kind === "upload-new").length;
    mem.sample();
  }
  {
    const end = await endOfWalk(db, pairId, (rel) => (rel.startsWith("moved/") ? hashOf(Number(rel.slice(6, -4))) : undefined), renamedFrom);
    renMoves += end.ops.filter((o) => o.kind === "move-remote").length;
    renUploads += end.ops.filter((o) => o.kind === "upload-new").length;
    mem.sample();
  }
  const renMs = Date.now() - renStart;
  // Files under RENAME_MIN_SIZE are re-uploaded by design (a move saves nothing).
  let expectMoves = 0;
  for (const i of renamedFrom) if (sizeFor(i) >= RENAME_MIN_SIZE) expectMoves++;
  console.log(`Rename ${RENAMED}:     ${(renMs / 1000).toFixed(1)}s, ${cpuSince(renCpu)}, ${renMoves} moves (${expectMoves} expected), ${renUploads} uploads, ${existsProbes} stats   ${renMoves === expectMoves && renMoves + renUploads === RENAMED ? "PASS" : "FAIL"}`);

  // ── Phase 3: queue throughput at depth ──
  const qStart = Date.now();
  db.transaction(() => db.enqueueOps(pairId, Array.from({ length: 20_000 }, (_, i) => ({ kind: "upload-new", payload: { i } })), Date.now()));
  const enqueueMs = Date.now() - qStart;
  const popStart = process.hrtime.bigint();
  const popped = db.popPendingOps(pairId, 100, Date.now());
  const popMs = Number(process.hrtime.bigint() - popStart) / 1e6;
  mem.sample();

  const peakRss = mem.peak();
  console.log(`Enqueue 20K:    ${enqueueMs}ms`);
  console.log(`Pop 100 @ 20K:  ${popMs.toFixed(2)}ms   ${popMs < 50 ? "PASS" : "FAIL - ops_pending index unused"}`);
  console.log(`Peak RSS:       ${mb(peakRss)}   target < 500 MB   ${peakRss < 500 * 1024 * 1024 ? "PASS" : "FAIL"}`);
  console.log(`Popped:         ${popped.length}`);
  console.log(`Total:          ${((Date.now() - t0) / 1000).toFixed(1)}s, ${cpuSince(cpu0)}`);

  db.close();
  await rm(dir, { recursive: true, force: true });
}

/**
 * Rename detection as the engine runs it (rename-candidates.ts): each window
 * stamps the tracked paths it saw with the walk's generation and holds its
 * rename candidates back; at the end of the (complete) walk the held files
 * are paired against the rows the walk did not see, and planned. `gone`
 * holds the indexes of files whose old path no longer exists on the
 * simulated disk; every other tracked path does.
 */
let scanGen = 0;
let held = new Map<string, LocalFile>();
let sizeMemo = new Map<number, boolean>();
let existsProbes = 0;
function newScan(db: SyncIndex, pairId: string): void {
  scanGen = db.nextScanGen(pairId);
  held = new Map();
  sizeMemo = new Map();
  existsProbes = 0;
}
/**
 * As the engine's drainWindow does it: ONE read of the window's rows (the
 * stamp's UPDATE ... RETURNING) answers the candidate check and the
 * planner's path lookups. Returns the rows by key (empty = none).
 */
function holdCandidates(db: SyncIndex, pairId: string, local: LocalView): Map<string, SyncFileRecord[]> {
  const keys = [...local.files.keys()];
  const rows = db.stampScanGenRows(pairId, keys, scanGen);
  for (const k of keys) if (!rows.has(indexPathKey(k))) rows.set(indexPathKey(k), []);
  const windowIdx = {
    getFileByPath: (_p: string, key: string) => rows.get(indexPathKey(key))?.[0],
    countHashedFilesBySize: (p: string, size: number, limit: number) => db.countHashedFilesBySize(p, size, limit),
  };
  for (const key of selectRenameCandidates(windowIdx, pairId, local.files, { sizeMemo })) {
    held.set(key, local.files.get(key)!);
    local.files.delete(key);
  }
  return rows;
}
function withRows(view: BaseView, rows: Map<string, SyncFileRecord[]>): BaseView {
  return {
    ...view,
    fileByPath: (key) => {
      const k = indexPathKey(key);
      return rows.has(k) ? rows.get(k)![0] : view.fileByPath(key);
    },
  };
}
async function endOfWalk(
  db: SyncIndex, pairId: string, hashFor: (relPath: string) => string | undefined, gone?: Set<number>,
): Promise<{ ops: ReturnType<typeof plan>; hashed: number }> {
  if (held.size === 0) return { ops: [], hashed: 0 };
  const r = await pairRenamesAfterWalk(db, pairId, held, scanGen, {
    exists: async (relPath) => {
      existsProbes++; // one stat in the engine
      const m = /file(\d+)\.bin$/.exec(relPath);
      return !(gone && m && gone.has(Number(m[1])));
    },
    hash: async (relPath) => hashFor(relPath),
  }, { concurrency: 3 });
  const ops = filterOpsForMode(
    plan({ local: { files: held, folders: new Set() }, remote: null, base: baseViewFor(db, pairId), conflictStrategy: "last-write-wins", localScanIncomplete: true, confirmedMissing: r.confirmedMissing }),
    "push-safe",
  );
  held = new Map();
  return { ops, hashed: r.hashed };
}

// ── Two-way scenario ────────────────────────────────────────────────
//
// Run it under vite-node (the reconciler's imports are bundler-style, which
// plain node cannot resolve), one size per process so peak RSS is honest:
//   npx vite-node scripts/perf-rig.ts twoway 50000
//
// A converged two-way pair on a REAL directory tree (empty files, created once
// under the OS temp dir and reused), a base index that matches it, and a fake
// server that serves the remote listing page by page, the way the real
// endpoint does. Measured: the poller's full listing, a full reconcile (walk +
// plan, expecting zero actions), and one delta cycle (one remote edit, one
// local edit) as the engine runs it.

async function twoWayMain(files: number): Promise<void> {
  const { existsSync, mkdirSync, statSync, writeFileSync } = await import("fs");
  const { RemotePoller } = await import("../src/main/sync/remote-poller");
  const { reconcile, reconcileWindowed } = await import("../src/main/sync/reconciler");
  // The engine plans a large tree's full walk in windows (low tier: 20,000
  // files a window). --unwindowed plans it in one walk, for comparison.
  const unwindowed = process.argv.includes("--unwindowed");
  const WINDOW_FILES = 20_000;
  const windowIo = {
    baseAtKey: (key: string) => db.listFilesAtPath(pairId, key),
    baseUnder: (d: string) => db.listFilesUnder(pairId, d),
    baseFoldersUnder: (d: string) => db.listFoldersUnder(pairId, d),
    basePathsUnder: (d: string) => db.iterRelPathsUnder(pairId, d),
  };
  const fullPlan = (snap: unknown, onProgress: () => void) => unwindowed
    ? reconcile(pair as never, snap as never, base, onProgress)
    : reconcileWindowed(pair as never, snap as never, base, windowIo, WINDOW_FILES, onProgress);
  // --memory: the in-memory listing (the pull modes, and two-way before the
  // remote store), for comparison. Imported only when used.
  const inMemory = process.argv.includes("--memory");
  const { SqliteRemoteStore } = inMemory ? { SqliteRemoteStore: null } : await import("../src/main/sync/remote-store");
  const folders = Math.max(10, Math.round(files / 16));
  const top = 100;
  const subOf = (i: number) => i % folders;
  // --long: names as long as real ones (about 110 characters a path), which
  // is what a scan's memory per file is made of.
  const long = process.argv.includes("--long");
  const topName = (j: number) => (long ? `Department ${j} shared documents` : `d${j}`);
  const subName = (k: number) => (long ? `Project ${k} working files and drafts` : `s${k}`);
  const fileName = (i: number) => (long ? `Quarterly report draft revision ${i}.docx` : `file${i}.bin`);
  const relOf = (i: number) => `${topName(subOf(i) % top)}/${subName(subOf(i))}/${fileName(i)}`;

  const treeRoot = join(tmpdir(), `dosya-perf-tree-${long ? "long-" : ""}${files}`);
  const marker = `${treeRoot}.ready`;
  if (!existsSync(marker)) {
    console.log(`Creating ${files.toLocaleString()} files under ${treeRoot} (once)...`);
    for (let k = 0; k < folders; k++) mkdirSync(join(treeRoot, topName(k % top), subName(k)), { recursive: true });
    for (let i = 0; i < files; i++) writeFileSync(join(treeRoot, relOf(i)), "");
    writeFileSync(marker, "");
  }

  const dir = await mkdtemp(join(tmpdir(), "dosya-perf2-"));
  const db = SyncIndex.open(join(dir, "index.db"));
  // The engine's page cache on a standard machine (resource-budget.ts), with
  // mmap off so RSS counts process memory, not mapped database pages.
  db.applyResourceLimits({ cacheKiB: 32 * 1024, mmapBytes: 0 });
  const pairId = "perf2";
  db.transaction(() => {
    for (let j = 0; j < top && j < folders; j++) {
      db.upsertFolder(pairId, { remoteId: `t${j}`, remoteName: topName(j), remoteParentId: "root", localPath: topName(j), syncedAt: 1 });
    }
    for (let k = 0; k < folders; k++) {
      db.upsertFolder(pairId, { remoteId: `s${k}`, remoteName: subName(k), remoteParentId: `t${k % top}`, localPath: `${topName(k % top)}/${subName(k)}`, syncedAt: 1 });
    }
    for (let i = 0; i < files; i++) {
      const rel = relOf(i);
      const st = statSync(join(treeRoot, rel));
      db.upsertFile(pairId, {
        remoteId: `r${i}`, remoteName: fileName(i), remoteFolderId: `s${subOf(i)}`,
        remoteSizeBytes: 0, remoteUpdatedAt: 1_700_000_000, remoteVersion: 1,
        localPath: rel, localSizeBytes: st.size, localMtimeMs: st.mtimeMs, syncedAt: 1,
      });
    }
  });

  const fileInfo = (i: number, updatedAt = 1_700_000_000) => ({
    id: `r${i}`, name: fileName(i), size_bytes: 0, mime_type: "application/octet-stream",
    extension: "bin", region: "eu", folder_id: `s${subOf(i)}`, updated_at: updatedAt, current_version: 1,
  });
  const folderList = () => {
    const out: { id: string; name: string; parent_id: string | null; file_count: number }[] = [];
    for (let j = 0; j < top && j < folders; j++) out.push({ id: `t${j}`, name: topName(j), parent_id: "root", file_count: 0 });
    for (let k = 0; k < folders; k++) out.push({ id: `s${k}`, name: subName(k), parent_id: `t${k % top}`, file_count: 0 });
    return out;
  };
  // The fake endpoint: 1,000-file pages, folders on the first page only.
  // A page is built when asked for and dropped after, as a real response is.
  let delta: ReturnType<typeof fileInfo>[] | null = null;
  const PAGE = 1_000;
  const client = {
    rateBudget: { remaining: Infinity, resetAt: 0 },
    async fetchSnapshotFast(
      _ws: string, _root: string | null, since?: number,
      onProgress?: (n: number, page: number) => void,
      onPage?: (page: { files: unknown[]; folders: unknown[] }) => void,
    ) {
      if (since !== undefined && delta) {
        return { files: delta, folders: [], deleted: { files: [], folders: [] }, truncated: false };
      }
      const all: unknown[] = [];
      for (let p = 0; p * PAGE < files; p++) {
        const page: unknown[] = [];
        for (let i = p * PAGE; i < Math.min(files, (p + 1) * PAGE); i++) page.push(fileInfo(i));
        const pageFolders = p === 0 ? folderList() : [];
        if (onPage) onPage({ files: page, folders: pageFolders });
        else all.push(...page);
        onProgress?.(Math.min(files, (p + 1) * PAGE), p);
        mem.sample();
      }
      return { files: onPage ? [] : all, folders: onPage ? [] : folderList(), deleted: { files: [], folders: [] }, truncated: false };
    },
  };

  const pair = {
    id: pairId, workspaceId: "ws", workspaceName: "ws", remoteFolderId: "root", remoteFolderName: "root",
    localPath: treeRoot, selectiveFolders: [], excludedPatterns: [], region: "eu", pollIntervalMs: 30_000,
    syncMode: "two-way", conflictStrategy: "keep-both", enabled: true, createdAt: 0,
  } as const;

  const mem = peakTracker();
  const ticker = setInterval(() => mem.sample(), 5);
  const base = baseViewFor(db, pairId);
  const rss0 = process.memoryUsage().rss;
  mem.sample();
  console.log(`Two-way (${inMemory ? "listing in memory" : "listing in SQLite"}, ${unwindowed ? "one walk" : `windows of ${WINDOW_FILES.toLocaleString()}`}): ${files.toLocaleString()} files in ${folders.toLocaleString()} folders; rss after setup ${mb(rss0)}`);

  // ── A: the poller's first (full) listing ──
  const pollCpu = process.cpuUsage();
  const pollStart = Date.now();
  const store = SqliteRemoteStore ? new SqliteRemoteStore(db, pairId, "root") : null;
  const poller = new RemotePoller(client as never, pair as never, store);
  phase("listing");
  const snapshot = await poller.fetchSnapshot();
  mem.sample();
  console.log(`Full listing:   ${((Date.now() - pollStart) / 1000).toFixed(1)}s, ${cpuSince(pollCpu)}, rss ${mb(process.memoryUsage().rss)}`);

  // ── B: full reconcile of the converged tree (walk + plan) ──
  const recCpu = process.cpuUsage();
  const recStart = Date.now();
  phase("fullwalk");
  const actions = await fullPlan(snapshot, () => mem.sample());
  mem.sample();
  console.log(`Full reconcile: ${((Date.now() - recStart) / 1000).toFixed(1)}s, ${cpuSince(recCpu)}, ${actions.length} actions   ${actions.length === 0 ? "PASS" : "FAIL"}`);

  // ── C: one delta cycle: one remote edit arrives, full reconcile again ──
  delta = [fileInfo(7, 1_800_000_000)];
  const dCpu = process.cpuUsage();
  const dStart = Date.now();
  phase("deltawalk");
  const snap2 = await poller.fetchSnapshot();
  const dActions = await fullPlan(snap2, () => mem.sample());
  mem.sample();
  const dl = dActions.filter((a) => a.type === "download-update").length;
  console.log(`Delta cycle:    ${((Date.now() - dStart) / 1000).toFixed(1)}s, ${cpuSince(dCpu)}, ${dActions.length} actions (${dl} download-update)   ${dActions.length === 1 && dl === 1 ? "PASS" : "FAIL"}  (full walk)`);

  // ── D: the same kind of cycle planned incrementally (two-way engine path) ──
  // One remote edit arrives and one local file is saved; only those are
  // planned (reconcileIncremental), against the store's change set.
  if (store) {
    const { reconcileIncremental } = await import("../src/main/sync/reconciler");
    store.consumeChanges();
    delta = [fileInfo(11, 1_900_000_000)];
    const edited = relOf(23);
    writeFileSync(join(treeRoot, edited), "saved");
    const iCpu = process.cpuUsage();
    const iStart = Date.now();
    phase("incr");
    const snap3 = await poller.fetchSnapshot();
    const changes = store.changes(1_000);
    const iActions = await reconcileIncremental(pair as never, snap3 as never, base, {
      paths: [edited],
      trees: [],
      remoteFileIds: changes.filter((c) => c.kind === "file").map((c) => c.remoteId),
      remoteFolders: [],
      baseAtKey: (key) => db.listFilesAtPath(pairId, key),
      baseUnder: (d) => db.listFilesUnder(pairId, d),
      baseFoldersUnder: (d) => db.listFoldersUnder(pairId, d),
    });
    mem.sample();
    const kinds = iActions.map((a) => a.type).sort().join(",");
    console.log(`Delta cycle:    ${((Date.now() - iStart) / 1000).toFixed(2)}s, ${cpuSince(iCpu)}, ${iActions.length} actions (${kinds})   ${kinds === "download-update,upload-update" ? "PASS" : "FAIL"}  (incremental)`);
    writeFileSync(join(treeRoot, edited), "");
  }

  clearInterval(ticker);
  console.log(`Peak RSS:       ${mb(mem.peak())} (setup ${mb(rss0)}, growth ${mb(mem.peak() - rss0)}); peak JS heap ${mb(mem.heapPeak())}`);
  console.log(`Total CPU:      ${cpuSince(pollCpu)}`);
  db.close();
  await rm(dir, { recursive: true, force: true });
}

// ── Pull scenario ───────────────────────────────────────────────────
//
//   npx vite-node scripts/perf-rig.ts pull 200000 [--memory]
//
// A converged pull pair: a base index that matches the server, the poller's
// full listing, then what the pull pass computes before it downloads (the
// out-of-step files, the case groups, the rows the listing lost) for: the
// converged tree, one remote edit (a delta), and a forced full refresh.
// --memory runs the pass as it was before the store: the in-memory snapshot,
// buildRemotePaths + findCaseCollisions over every file, and a base-row read
// per listed file (twice).

async function pullMain(files: number): Promise<void> {
  const { RemotePoller } = await import("../src/main/sync/remote-poller");
  const inMemory = process.argv.includes("--memory");
  const { SqliteRemoteStore } = await import("../src/main/sync/remote-store");
  const { pullCollisions, pullDelta, pullNotListedCount, pullOutOfStep } = await import("../src/main/sync/pull-plan");
  const { buildRemotePaths } = await import("../src/main/sync/remote-paths");
  const { findCaseCollisions, FOLDS_CASE } = await import("../src/main/sync/case-collisions");
  const { normalizeRel } = await import("../src/main/sync/paths");
  const folders = Math.max(10, Math.round(files / 16));
  const top = 100;
  const subOf = (i: number) => i % folders;

  const dir = await mkdtemp(join(tmpdir(), "dosya-perf3-"));
  const db = SyncIndex.open(join(dir, "index.db"));
  db.applyResourceLimits({ cacheKiB: 32 * 1024, mmapBytes: 0 });
  const pairId = "perf3";
  db.transaction(() => {
    for (let i = 0; i < files; i++) {
      db.upsertFile(pairId, {
        remoteId: `r${i}`, remoteName: `file${i}.bin`, remoteFolderId: `s${subOf(i)}`,
        remoteSizeBytes: 0, remoteUpdatedAt: 1_700_000_000, remoteVersion: 1,
        localPath: `d${subOf(i) % top}/s${subOf(i)}/file${i}.bin`, localSizeBytes: 0, localMtimeMs: 1, syncedAt: 1,
      });
    }
  });
  const fileInfo = (i: number, updatedAt = 1_700_000_000) => ({
    id: `r${i}`, name: `file${i}.bin`, size_bytes: 0, mime_type: "application/octet-stream",
    extension: "bin", region: "eu", folder_id: `s${subOf(i)}`, updated_at: updatedAt, current_version: 1,
  });
  const folderList = () => {
    const out: { id: string; name: string; parent_id: string | null; file_count: number }[] = [];
    for (let j = 0; j < top && j < folders; j++) out.push({ id: `t${j}`, name: `d${j}`, parent_id: "root", file_count: 0 });
    for (let k = 0; k < folders; k++) out.push({ id: `s${k}`, name: `s${k}`, parent_id: `t${k % top}`, file_count: 0 });
    return out;
  };
  let delta: ReturnType<typeof fileInfo>[] | null = null;
  const edited = new Set<number>();
  const PAGE = 1_000;
  const client = {
    rateBudget: { remaining: Infinity, resetAt: 0 },
    async fetchSnapshotFast(
      _ws: string, _root: string | null, since?: number,
      onProgress?: (n: number, page: number) => void,
      onPage?: (page: { files: unknown[]; folders: unknown[] }) => void,
    ) {
      if (since !== undefined && delta) {
        return { files: delta, folders: [], deleted: { files: [], folders: [] }, truncated: false };
      }
      const all: unknown[] = [];
      for (let p = 0; p * PAGE < files; p++) {
        const page: unknown[] = [];
        for (let i = p * PAGE; i < Math.min(files, (p + 1) * PAGE); i++) page.push(fileInfo(i, edited.has(i) ? 1_800_000_000 : 1_700_000_000));
        const pageFolders = p === 0 ? folderList() : [];
        if (onPage) onPage({ files: page, folders: pageFolders });
        else all.push(...page);
        onProgress?.(Math.min(files, (p + 1) * PAGE), p);
        mem.sample();
      }
      return { files: onPage ? [] : all, folders: onPage ? [] : folderList(), deleted: { files: [], folders: [] }, truncated: false };
    },
  };
  const pair = {
    id: pairId, workspaceId: "ws", workspaceName: "ws", remoteFolderId: "root", remoteFolderName: "root",
    localPath: "/nonexistent", selectiveFolders: [], excludedPatterns: [], region: "eu", pollIntervalMs: 30_000,
    syncMode: "pull", conflictStrategy: "keep-both", enabled: true, createdAt: 0,
  } as const;
  const base = { getFileById: (id: string) => db.getFileById(pairId, id), iterFiles: () => db.iterFiles(pairId) };

  /** What the pass computes before downloading: [out of step, collisions, lost rows]. */
  const select = (snapshot: any): [number, number, number] => {
    if (inMemory) {
      // The pass before the store, verbatim in what it touches.
      const { filePathMap } = buildRemotePaths(snapshot.files, snapshot.folders, "root", normalizeRel);
      const collisions = findCaseCollisions([...filePathMap].map(([remoteId, relPath]) => ({ remoteId, relPath })), FOLDS_CASE);
      let needed = 0;
      for (const [id, file] of snapshot.files) {
        const existing = db.getFileById(pairId, id);
        if (!existing || file.updated_at !== existing.remoteUpdatedAt || file.size_bytes !== existing.remoteSizeBytes) needed++;
      }
      let out = 0;
      for (const [id, file] of snapshot.files) {
        const existing = db.getFileById(pairId, id);
        if (!existing || file.updated_at !== existing.remoteUpdatedAt || file.size_bytes !== existing.remoteSizeBytes) out++;
      }
      const remoteIds = new Set(snapshot.files.keys());
      let lost = 0;
      for (const r of db.iterFiles(pairId)) if (!remoteIds.has(r.remoteId)) lost++;
      mem.sample();
      return [out, collisions.size, lost];
    }
    const groups = pullCollisions(snapshot, () => false, FOLDS_CASE);
    let needed = 0;
    for (const _ of pullOutOfStep(snapshot, base)) needed++;
    let out = 0;
    for (const _ of pullOutOfStep(snapshot, base)) out++;
    const lost = pullNotListedCount(snapshot, base);
    mem.sample();
    return [out, groups.length, lost];
  };
  /** A delta pass as the engine plans it after a converged pass: from the change set. */
  const selectDelta = (st: InstanceType<typeof SqliteRemoteStore>): [number, number, number] => {
    const ids = st.changes(5_001).filter((c) => c.kind === "file").map((c) => c.remoteId);
    const d = pullDelta(st, (x) => db.getFilesByIds(pairId, x), ids, () => false, (rel) => indexPathKey(rel));
    mem.sample();
    return [d.outOfStep.length, d.collisions.length, d.notListed.length];
  };

  const mem = peakTracker();
  const ticker = setInterval(() => mem.sample(), 5);
  if (global.gc) global.gc();
  const rss0 = process.memoryUsage().rss;
  const heap0 = process.memoryUsage().heapUsed;
  mem.sample();
  console.log(`Pull (${inMemory ? "snapshot in memory" : "listing in SQLite"}): ${files.toLocaleString()} files in ${folders.toLocaleString()} folders; rss after setup ${mb(rss0)}, heap ${mb(heap0)}`);

  const store = inMemory ? null : new SqliteRemoteStore(db, pairId, "root");
  const poller = new RemotePoller(client as never, pair as never, store);

  const aCpu = process.cpuUsage();
  const aStart = Date.now();
  const snap = await poller.fetchSnapshot();
  console.log(`Full listing:   ${((Date.now() - aStart) / 1000).toFixed(1)}s, ${cpuSince(aCpu)}`);

  const bCpu = process.cpuUsage();
  const bStart = Date.now();
  const b = select(store ? store : snap);
  console.log(`Pass, converged: ${((Date.now() - bStart) / 1000).toFixed(2)}s, ${cpuSince(bCpu)}, out-of-step ${b[0]}, groups ${b[1]}, lost ${b[2]}   ${b[0] === 0 && b[2] === 0 ? "PASS" : "FAIL"}`);
  if (store) store.consumeChanges();

  delta = [fileInfo(7, 1_800_000_000)];
  edited.add(7);
  const cCpu = process.cpuUsage();
  const cStart = Date.now();
  phase("pulldelta");
  const snap2 = await poller.fetchSnapshot();
  const c = store ? selectDelta(store) : select(snap2);
  console.log(`Delta + pass:   ${((Date.now() - cStart) / 1000).toFixed(2)}s, ${cpuSince(cCpu)}, out-of-step ${c[0]}   ${c[0] === 1 ? "PASS" : "FAIL"}`);
  if (store) store.consumeChanges();

  // A forced full refresh (the hourly one), with one more edit on the server.
  delta = null;
  edited.add(11);
  (poller as any).lastFullSnapshotAt = 0;
  const dCpu = process.cpuUsage();
  const dStart = Date.now();
  phase("pullfull");
  const snap3 = await poller.fetchSnapshot();
  const d = select(store ? store : snap3);
  console.log(`Full refresh:   ${((Date.now() - dStart) / 1000).toFixed(1)}s, ${cpuSince(dCpu)}, out-of-step ${d[0]}   ${d[0] === 2 ? "PASS" : "FAIL"}`);

  clearInterval(ticker);
  console.log(`Peak RSS:       ${mb(mem.peak())} (setup ${mb(rss0)}, growth ${mb(mem.peak() - rss0)}); peak JS heap ${mb(mem.heapPeak())} (setup ${mb(heap0)}, growth ${mb(mem.heapPeak() - heap0)})`);
  db.close();
  await rm(dir, { recursive: true, force: true });
}

if (ARGS.mode === "pull") {
  pullMain(ARGS.files).catch((err) => {
    console.error(err);
    process.exit(1);
  });
} else if (ARGS.mode === "twoway") {
  twoWayMain(ARGS.files).catch((err) => {
    console.error(err);
    process.exit(1);
  });
} else {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
