import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { DatabaseSync } from "node:sqlite";
import { SyncIndex, indexPathKey } from "./index-db.ts";
import {
  markRenameCandidates, pairRenamesAfterWalk, selectRenameCandidates, RENAME_MIN_SIZE,
} from "./rename-candidates.ts";
import { plan, type BaseView, type LocalFile, type PlanOp } from "./planner.ts";
import type { SyncFileRecord } from "./types.ts";

// H5: push-mode rename detection used to stat nearly every tracked file of
// a matching size (187k stats for 2,000 new files at 200k tracked) and keep
// a memo of them all. Now the walk stamps what it saw and pairs the held
// candidates at its end with indexed queries. These check the new path
// against the old one, which is the reference semantics when the whole
// tree is ONE window.

function rng(seed: number) {
  let x = seed >>> 0 || 1;
  return () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 0x100000000; };
}

function baseOf(db: SyncIndex, pairId: string): BaseView {
  return {
    fileByPath: (k) => db.getFileByPath(pairId, k),
    fileById: (id) => db.getFileById(pairId, id),
    files: () => db.iterFiles(pairId),
    folderByPath: (k) => db.getFolder(pairId, k),
    folders: () => db.iterFolders(pairId),
    filesByContent: (h, s) => db.findFilesByContentHash(pairId, h, s),
  };
}

function rec(id: string, localPath: string, size: number, hash?: string): SyncFileRecord {
  return {
    remoteId: id, remoteName: localPath.split("/").pop()!, remoteFolderId: null,
    remoteSizeBytes: size, remoteUpdatedAt: 1, remoteVersion: 1,
    localPath, localSizeBytes: size, localMtimeMs: 1, syncedAt: 1,
    ...(hash ? { contentHash: hash } : {}),
  };
}

interface World {
  rows: SyncFileRecord[];
  /** What is on disk: path -> [size, hash]. */
  disk: Map<string, [number, string]>;
  /** Disk paths in walk order; a skipped path is on disk but not walked. */
  walked: string[];
}

function randomWorld(r: () => number): World {
  const sizes = [100, RENAME_MIN_SIZE, 5000, 8000, 12000];
  const rows: SyncFileRecord[] = [];
  const disk = new Map<string, [number, string]>();
  const n = 20 + Math.floor(r() * 40);
  for (let i = 0; i < n; i++) {
    const size = sizes[Math.floor(r() * sizes.length)];
    // A few shared contents, so ties and duplicate bytes occur.
    const hash = r() < 0.3 ? `dup${Math.floor(r() * 4)}_${size}` : `h${i}`;
    const path = `d${Math.floor(r() * 4)}/f${i}.bin`;
    rows.push(rec(`r${i}`, path, size, r() < 0.85 ? hash : undefined));
    const fate = r();
    if (fate < 0.55) disk.set(path, [size, hash]); // unchanged
    else if (fate < 0.75) disk.set(`moved/m${i}.bin`, [size, hash]); // renamed
    else if (fate < 0.85) { disk.set(path, [size, hash]); disk.set(`copy/c${i}.bin`, [size, hash]); } // copied
    // else: deleted
  }
  const extra = Math.floor(r() * 15);
  for (let k = 0; k < extra; k++) {
    const size = sizes[Math.floor(r() * sizes.length)];
    disk.set(`new/n${k}.bin`, [size, r() < 0.3 ? `dup${Math.floor(r() * 4)}_${size}` : `x${k}`]);
  }
  const paths = [...disk.keys()].sort(() => r() - 0.5);
  // Some tracked paths are on disk but the walk does not list them
  // (excluded, a symlink, a stat that failed).
  const walked = paths.filter((p) => !(p.startsWith("d") && r() < 0.1));
  return { rows, disk, walked };
}

function localFiles(world: World, paths: string[]): Map<string, LocalFile> {
  const m = new Map<string, LocalFile>();
  for (const p of paths) m.set(p, { relPath: p, sizeBytes: world.disk.get(p)![0], mtimeMs: 1 });
  return m;
}

const probeFor = (world: World, counter?: { stats: number }) => ({
  exists: async (p: string) => { if (counter) counter.stats++; return world.disk.has(p); },
  hash: async (p: string) => world.disk.get(p)?.[1],
});

const summary = (ops: PlanOp[]) => ops
  .filter((o) => o.kind === "move-remote" || o.kind === "upload-new")
  .map((o) => (o.kind === "move-remote" ? `move ${o.fromRelPath} -> ${o.toRelPath}` : `upload ${o.relPath}`))
  .sort();

async function freshIndex(rows: SyncFileRecord[]): Promise<{ db: SyncIndex; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), "dosya-renwalk-"));
  const db = SyncIndex.open(join(dir, "i.db"));
  db.transaction(() => { for (const row of rows) db.upsertFile("p", row); });
  return { db, dir };
}

test("windowed walk-generation pairing equals the one-window reference on random trees", async () => {
  let moves = 0;
  for (let seed = 1; seed <= 120; seed++) {
    const world = randomWorld(rng(seed));

    // Reference: the old detection with the whole walk as one window.
    const ref = await freshIndex(world.rows);
    let want: string[];
    try {
      const files = localFiles(world, world.walked);
      const { confirmedMissing } = await markRenameCandidates(ref.db, "p", files, probeFor(world), { concurrency: 2 });
      want = summary(plan({ local: { files, folders: new Set() }, remote: null, base: baseOf(ref.db, "p"), conflictStrategy: "keep-both", localScanIncomplete: true, confirmedMissing }));
    } finally { ref.db.close(); await rm(ref.dir, { recursive: true, force: true }); }
    moves += want.filter((w) => w.startsWith("move")).length;

    // New: random windows, stamp + hold, pair at the end.
    const cur = await freshIndex(world.rows);
    try {
      const r = rng(seed * 7919);
      const gen = cur.db.nextScanGen("p");
      const held = new Map<string, LocalFile>();
      const memo = new Map<number, boolean>();
      const got: PlanOp[] = [];
      for (let i = 0; i < world.walked.length;) {
        const w = 1 + Math.floor(r() * 8);
        const files = localFiles(world, world.walked.slice(i, i + w));
        i += w;
        cur.db.stampScanGen("p", files.keys(), gen);
        for (const key of selectRenameCandidates(cur.db, "p", files, { sizeMemo: memo })) {
          held.set(key, files.get(key)!);
          files.delete(key);
        }
        got.push(...plan({ local: { files, folders: new Set() }, remote: null, base: baseOf(cur.db, "p"), conflictStrategy: "keep-both", localScanIncomplete: true, confirmedMissing: new Set() }));
      }
      const counter = { stats: 0 };
      const { confirmedMissing } = await pairRenamesAfterWalk(cur.db, "p", held, gen, probeFor(world, counter), { concurrency: 2 });
      got.push(...plan({ local: { files: held, folders: new Set() }, remote: null, base: baseOf(cur.db, "p"), conflictStrategy: "keep-both", localScanIncomplete: true, confirmedMissing }));
      assert.deepEqual(summary(got), want, `seed ${seed}`);
      // Stats only for rows whose (size, hash) matched a new file.
      assert.ok(counter.stats <= world.rows.length, `seed ${seed}`);
    } finally { cur.db.close(); await rm(cur.dir, { recursive: true, force: true }); }
  }
  // The trees really exercise renames (and so the tie-break among duplicates).
  assert.ok(moves > 200, `only ${moves} moves`);
});

test("a tracked file the walk skipped but that is still on disk is never a rename source", async () => {
  const { db, dir } = await freshIndex([rec("a", "excluded/big.bin", 10_000, "h1")]);
  try {
    const gen = db.nextScanGen("p");
    const held = new Map([["new.bin", { relPath: "new.bin", sizeBytes: 10_000, mtimeMs: 1 } as LocalFile]]);
    const r = await pairRenamesAfterWalk(db, "p", held, gen, { exists: async () => true, hash: async () => "h1" }, { concurrency: 1 });
    assert.equal(r.confirmedMissing.size, 0);
    assert.equal(r.probes, 1);
  } finally { db.close(); await rm(dir, { recursive: true, force: true }); }
});

test("a row seen by the walk is never unseen, small files are never held, and a size over the cap is skipped", async () => {
  const rows = [rec("a", "x.bin", 10_000, "h1"), rec("s", "small.bin", 100, "hs")];
  for (let i = 0; i < 5; i++) rows.push(rec(`c${i}`, `crowd/${i}.bin`, 7_000, `hc${i}`));
  const { db, dir } = await freshIndex(rows);
  try {
    const gen = db.nextScanGen("p");
    db.stampScanGen("p", ["x.bin"], gen);
    assert.equal(db.countUnseenHashedFilesBySize("p", 10_000, gen, 10), 0);
    assert.equal(db.findUnseenFilesByContent("p", "h1", 10_000, gen).length, 0);
    const files = new Map<string, LocalFile>([
      ["tiny.bin", { relPath: "tiny.bin", sizeBytes: 100, mtimeMs: 1 }],
      ["crowded.bin", { relPath: "crowded.bin", sizeBytes: 7_000, mtimeMs: 1 }],
      ["twin.bin", { relPath: "twin.bin", sizeBytes: 10_000, mtimeMs: 1 }],
    ]);
    assert.deepEqual(selectRenameCandidates(db, "p", files, { maxRowsPerSize: 4 }), ["twin.bin"]);
  } finally { db.close(); await rm(dir, { recursive: true, force: true }); }
});

test("scan generations: a fresh one is above every stamp, and an older app's rows read as unseen", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dosya-scangen-"));
  try {
    // A database from before the column existed (schema 5 shape for files).
    const raw = new DatabaseSync(join(dir, "i.db"));
    raw.exec(`CREATE TABLE files (
      pair_id TEXT NOT NULL, remote_id TEXT NOT NULL, rel_path TEXT NOT NULL, path_key TEXT NOT NULL,
      remote_name TEXT NOT NULL, remote_folder_id TEXT, remote_size INTEGER NOT NULL,
      remote_updated_at INTEGER NOT NULL, remote_version INTEGER NOT NULL, local_size INTEGER NOT NULL,
      local_mtime_ms REAL NOT NULL, content_hash TEXT, synced_at INTEGER NOT NULL, PRIMARY KEY (pair_id, remote_id))`);
    raw.exec(`INSERT INTO files VALUES ('p','old','a.bin','a.bin','a.bin',NULL,9000,1,1,9000,1,'h',1)`);
    raw.close();
    let db = SyncIndex.open(join(dir, "i.db"));
    const g1 = db.nextScanGen("p");
    assert.ok(g1 >= 1);
    assert.equal(db.countUnseenHashedFilesBySize("p", 9000, g1, 5), 1);
    db.stampScanGen("p", ["a.bin"], g1);
    assert.equal(db.countUnseenHashedFilesBySize("p", 9000, g1, 5), 0);
    db.close();
    // An older app writes a row (no scan_gen in its INSERT) and the counter
    // in meta is lost: the next generation is still above every stamp.
    const old = new DatabaseSync(join(dir, "i.db"));
    old.exec(`INSERT INTO files (pair_id, remote_id, rel_path, path_key, remote_name, remote_folder_id, remote_size,
      remote_updated_at, remote_version, local_size, local_mtime_ms, content_hash, synced_at)
      VALUES ('p','new','b.bin','b.bin','b.bin',NULL,9000,1,1,9000,1,'h2',1)`);
    old.exec(`DELETE FROM meta WHERE key = 'scan_gen:p'`);
    old.close();
    db = SyncIndex.open(join(dir, "i.db"));
    const g2 = db.nextScanGen("p");
    assert.ok(g2 > g1);
    assert.equal(db.countUnseenHashedFilesBySize("p", 9000, g2, 5), 2);
    assert.equal(db.getMeta("schema_version"), "10");
    db.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("stampScanGenRows stamps a window's keys and returns every row at them, newest first", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dosya-stamprows-"));
  try {
    const db = SyncIndex.open(join(dir, "i.db"));
    const rec = (id: string, path: string, syncedAt: number) => ({
      remoteId: id, remoteName: path, remoteFolderId: null, remoteSizeBytes: 9000, remoteUpdatedAt: 1, remoteVersion: 1,
      localPath: path, localSizeBytes: 9000, localMtimeMs: 1, syncedAt, contentHash: `h${id}`,
    });
    db.upsertFile("p", rec("a1", "a.bin", 1));
    db.upsertFile("p", rec("a2", "A.bin", 5)); // same key where the disk folds case
    db.upsertFile("p", rec("b", "b.bin", 1));
    db.upsertFile("p", rec("c", "c.bin", 1));
    const gen = db.nextScanGen("p");
    const rows = db.stampScanGenRows("p", ["a.bin", "b.bin", "new.bin"], gen);
    assert.equal(rows.get("new.bin"), undefined);
    assert.deepEqual(rows.get("b.bin")?.map((r) => r.remoteId), ["b"]);
    assert.equal(rows.get(indexPathKey("a.bin"))?.[0].remoteId, db.getFileByPath("p", "a.bin")?.remoteId);
    // Stamped: only c is unseen - plus A.bin where the disk keeps case apart
    // (Linux CI), since there it is its own key and the walk never named it.
    // A second read in the same walk still returns the rows.
    const caseFolds = indexPathKey("A.bin") === indexPathKey("a.bin");
    assert.equal(db.countUnseenHashedFilesBySize("p", 9000, gen, 10), caseFolds ? 1 : 2);
    assert.deepEqual(db.stampScanGenRows("p", ["b.bin"], gen).get("b.bin")?.map((r) => r.remoteId), ["b"]);
    // The counter is trusted: no full scan per walk, and still above every stamp.
    assert.equal(db.nextScanGen("p"), gen + 1);
    db.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});
