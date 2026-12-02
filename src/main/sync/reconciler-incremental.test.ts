// @vitest-environment node
//
// vitest: reconciler.ts's import graph is bundler-style (see vitest.config.ts).
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mkdir, mkdtemp, rename, rm, stat, utimes, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { SyncIndex } from "./index-db";
import { SqliteRemoteStore } from "./remote-store";
import { reconcile, reconcileIncremental, type IncrementalScope } from "./reconciler";
import type { BaseView } from "./planner";
import type { RemoteFileInfo, RemoteFolderInfo, SyncAction, SyncPair } from "./types";

/**
 * P3's equivalence proof. From a converged pair (disk, base and listing all
 * agree), random local and remote changes are applied; the watcher's events
 * and the store's change set become an incremental scope. The incremental
 * plan must then be EXACTLY the full plan: same actions, same stale records,
 * same withheld deletions. Since out-of-scope paths were converged, the full
 * plan has nothing to do there, and inside the scope both run the one
 * planner on the same inputs - which is what this checks, on a real disk.
 */

const ROOT_ID = "root";
const FOLDS = process.platform === "darwin" || process.platform === "win32";

let dir: string;
let db: SyncIndex;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dosya-incr-"));
  db = SyncIndex.open(join(dir, "index.db"));
});
afterEach(async () => {
  db.close();
  await rm(dir, { recursive: true, force: true });
});

function rng(seed: number): () => number {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13; x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5; x >>>= 0;
    return x / 0x100000000;
  };
}
const pick = <T,>(r: () => number, xs: T[]): T => xs[Math.floor(r() * xs.length)];

function baseView(pairId: string): BaseView {
  return {
    fileByPath: (key) => db.getFileByPath(pairId, key),
    fileById: (id) => db.getFileById(pairId, id),
    files: () => db.iterFiles(pairId),
    folderByPath: (key) => db.getFolder(pairId, key),
    folders: () => db.iterFolders(pairId),
    filesByContent: (h, s) => db.findFilesByContentHash(pairId, h, s),
    count: () => db.countFiles(pairId),
  };
}

/** Actions without the parts that differ by construction (generated ids, clocks). */
function norm(actions: SyncAction[]): string[] {
  return actions.map((a) => {
    const copy: any = JSON.parse(JSON.stringify(a));
    if (copy.conflict) { delete copy.conflict.id; delete copy.conflict.detectedAt; }
    return JSON.stringify(copy);
  }).sort();
}

interface World {
  pair: SyncPair;
  root: string;
  store: SqliteRemoteStore;
  folders: Map<string, RemoteFolderInfo>;
  files: Map<string, RemoteFileInfo>;
  paths: string[];   // tracked file paths (converged)
  dirs: string[];    // tracked folder paths
  now: number;
}

const FOLDER_NAMES = ["Docs", "Photos", "work", "Café", "x"];

async function converged(seed: number, r: () => number): Promise<World> {
  const root = join(dir, `tree${seed}`);
  await mkdir(root, { recursive: true });
  const pairId = `p${seed}`;
  const pair = {
    id: pairId, localPath: root, remoteFolderId: ROOT_ID, excludedPatterns: ["node_modules"],
    conflictStrategy: r() < 0.5 ? "keep-both" : "last-write-wins", syncMode: "two-way",
  } as unknown as SyncPair;
  const folders = new Map<string, RemoteFolderInfo>();
  const dirs: string[] = [];
  const nFolders = 2 + Math.floor(r() * 4);
  for (let i = 0; i < nFolders; i++) {
    const parentIdx = i > 0 && r() < 0.4 ? Math.floor(r() * i) : -1;
    const name = `${pick(r, FOLDER_NAMES)}${i}`;
    const parent = parentIdx >= 0 ? `f${parentIdx}` : ROOT_ID;
    const relPath = parentIdx >= 0 ? `${dirs[parentIdx]}/${name}` : name;
    folders.set(`f${i}`, { id: `f${i}`, name, parent_id: parent, file_count: 0 });
    dirs.push(relPath);
    await mkdir(join(root, relPath), { recursive: true });
    db.upsertFolder(pairId, { remoteId: `f${i}`, remoteName: name, remoteParentId: parent, localPath: relPath, syncedAt: 1 });
  }
  const files = new Map<string, RemoteFileInfo>();
  const paths: string[] = [];
  const nFiles = 4 + Math.floor(r() * 12);
  for (let i = 0; i < nFiles; i++) {
    const folderIdx = r() < 0.3 ? -1 : Math.floor(r() * nFolders);
    const name = `file${i}${r() < 0.2 ? ".TXT" : ".txt"}`;
    const relPath = folderIdx >= 0 ? `${dirs[folderIdx]}/${name}` : name;
    const content = "x".repeat(1 + Math.floor(r() * 20));
    await writeFile(join(root, relPath), content);
    const mtime = new Date(1_700_000_000_000 + i * 1000);
    await utimes(join(root, relPath), mtime, mtime);
    const st = await stat(join(root, relPath));
    const info: RemoteFileInfo = {
      id: `r${i}`, name, folder_id: folderIdx >= 0 ? `f${folderIdx}` : null, size_bytes: content.length,
      updated_at: 1_700_000_000 + i, current_version: 1, mime_type: "text/plain", extension: "txt", region: "eu",
    };
    files.set(info.id, info);
    paths.push(relPath);
    db.upsertFile(pairId, {
      remoteId: info.id, remoteName: name, remoteFolderId: info.folder_id, remoteSizeBytes: info.size_bytes,
      remoteUpdatedAt: info.updated_at, remoteVersion: 1, localPath: relPath, localSizeBytes: st.size,
      localMtimeMs: st.mtimeMs, syncedAt: 1,
    });
  }
  const store = new SqliteRemoteStore(db, pairId, ROOT_ID);
  store.beginFull();
  store.fullFolders([...folders.values()]);
  store.fullFilesPage([...files.values()]);
  store.endFull();
  store.consumeChanges();
  return { pair, root, store, folders, files, paths, dirs, now: 1_800_000_000_000 };
}

async function touch(w: World, relPath: string, content: string): Promise<void> {
  await writeFile(join(w.root, relPath), content);
  w.now += 7_000;
  const t = new Date(w.now);
  await utimes(join(w.root, relPath), t, t);
}

describe("incremental two-way planning equals the full plan", () => {
  test("randomized local + remote histories", async () => {
    const tally = { actions: 0, deletes: 0, conflicts: 0, moves: 0, folders: 0 };
    for (let seed = 1; seed <= 150; seed++) {
      const r = rng(seed * 104729);
      const w = await converged(seed, r);
      const paths: string[] = [];
      const trees: string[] = [];

      // ── local changes, reported as the watcher reports them ──
      const nLocal = Math.floor(r() * 5);
      for (let k = 0; k < nLocal; k++) {
        const roll = r();
        const target = pick(r, w.paths);
        const exists = async (rel: string) => stat(join(w.root, rel)).then(() => true, () => false);
        if (roll < 0.25) {
          if (!(await exists(target))) continue; // its folder went earlier in this history
          await touch(w, target, `edited ${seed} ${k} ${"y".repeat(Math.floor(r() * 5))}`);
          paths.push(target);
        } else if (roll < 0.4) {
          await rm(join(w.root, target), { force: true });
          paths.push(target);
        } else if (roll < 0.55) {
          const d = r() < 0.5 ? pick(r, w.dirs) : "";
          const rel = `${d && (await exists(d)) ? d + "/" : ""}new${seed}-${k}.txt`;
          await touch(w, rel, `new ${k}`);
          paths.push(rel);
        } else if (roll < 0.65) {
          const to = `${target.includes("/") ? target.slice(0, target.lastIndexOf("/") + 1) : ""}renamed${seed}-${k}.txt`;
          await rename(join(w.root, target), join(w.root, to)).catch(() => {});
          paths.push(target, to);
        } else if (roll < 0.72 && FOLDS) {
          // Case-only rename: the watcher reports both spellings.
          const leaf = target.slice(target.lastIndexOf("/") + 1);
          const to = target.slice(0, target.length - leaf.length) + leaf.toUpperCase();
          if (to !== target) {
            await rename(join(w.root, target), join(w.root, to)).catch(() => {});
            paths.push(target, to);
          }
        } else if (roll < 0.82) {
          const d = pick(r, w.dirs);
          await rm(join(w.root, d), { recursive: true, force: true });
          trees.push(d);
        } else if (roll < 0.92) {
          const d = `fresh${seed}-${k}/inner`;
          await mkdir(join(w.root, d), { recursive: true });
          await touch(w, `${d}/a.txt`, "a");
          await touch(w, `fresh${seed}-${k}/b.txt`, "bb");
          trees.push(`fresh${seed}-${k}`);
        } else {
          await mkdir(join(w.root, "node_modules"), { recursive: true });
          await touch(w, "node_modules/ignored.js", "1");
          trees.push("node_modules");
        }
      }

      // ── remote changes, through the store's delta merge ──
      const nRemote = Math.floor(r() * 4);
      const delta = { files: [] as RemoteFileInfo[], deletedFiles: [] as string[], deletedFolders: [] as string[], folders: [] as RemoteFolderInfo[] };
      // Both sides edit one file (a conflict, or last-write-wins) about half the time.
      if (r() < 0.5 && paths.length > 0) {
        const rec = db.getFileByPath(w.pair.id, paths[0]);
        const cur = rec ? w.files.get(rec.remoteId) : undefined;
        if (cur) {
          const next = { ...cur, updated_at: cur.updated_at + 50, size_bytes: cur.size_bytes + 2, current_version: cur.current_version + 1 };
          w.files.set(cur.id, next);
          delta.files.push(next);
        }
      }
      for (let k = 0; k < nRemote; k++) {
        const roll = r();
        const id = `r${Math.floor(r() * w.files.size)}`;
        const cur = w.files.get(id);
        if (roll < 0.3 && cur) {
          const next = { ...cur, updated_at: cur.updated_at + 100 + k, size_bytes: cur.size_bytes + 1, current_version: cur.current_version + 1 };
          w.files.set(id, next);
          delta.files.push(next);
        } else if (roll < 0.45 && cur) {
          w.files.delete(id);
          delta.deletedFiles.push(id);
        } else if (roll < 0.6) {
          const nid = `n${seed}-${k}`;
          const info: RemoteFileInfo = { id: nid, name: `remote${k}.txt`, folder_id: r() < 0.5 ? null : pick(r, [...w.folders.keys()]), size_bytes: 3, updated_at: 1_900_000_000, current_version: 1, mime_type: "text/plain", extension: "txt", region: "eu" };
          w.files.set(nid, info);
          delta.files.push(info);
        } else if (roll < 0.72 && cur) {
          const moved = { ...cur, folder_id: r() < 0.3 ? null : pick(r, [...w.folders.keys()]), name: r() < 0.5 ? cur.name : `moved${k}.txt` };
          w.files.set(id, moved);
          delta.files.push(moved);
        } else if (roll < 0.84) {
          const fid = pick(r, [...w.folders.keys()]);
          const f = w.folders.get(fid)!;
          w.folders.set(fid, { ...f, name: `${f.name}-renamed` });
        } else if (roll < 0.92) {
          const fid = `nf${seed}-${k}`;
          w.folders.set(fid, { id: fid, name: `remoteDir${k}`, parent_id: ROOT_ID, file_count: 0 });
        } else {
          const fid = pick(r, [...w.folders.keys()]);
          w.folders.delete(fid);
          delta.deletedFolders.push(fid);
          for (const [fileId, f] of w.files) {
            if (f.folder_id === fid) { w.files.delete(fileId); delta.deletedFiles.push(fileId); }
          }
        }
      }
      // A delta's folder list is the whole visible set (first page).
      delta.folders = [...w.folders.values()];
      w.store.applyDelta(delta);

      const changes = w.store.changes(10_000);
      const scope: IncrementalScope = {
        paths,
        trees,
        remoteFileIds: changes.filter((c) => c.kind === "file").map((c) => c.remoteId),
        remoteFolders: changes.filter((c) => c.kind === "folder").map((c) => ({ remoteId: c.remoteId, oldPath: c.oldPath })),
        baseAtKey: (key) => db.listFilesAtPath(w.pair.id, key),
        baseUnder: (d) => db.listFilesUnder(w.pair.id, d),
        baseFoldersUnder: (d) => db.listFoldersUnder(w.pair.id, d),
      };

      const base = baseView(w.pair.id);
      const fullStale: string[][] = [];
      const incrStale: string[][] = [];
      const fullHeld: unknown[] = [];
      const incrHeld: unknown[] = [];
      const full = await reconcile(w.pair, w.store, base, undefined, undefined, undefined,
        (n, why) => fullHeld.push([n, why]), (ids) => fullStale.push([...ids].sort()));
      const incr = await reconcileIncremental(w.pair, w.store, base, scope, undefined, undefined,
        (n, why) => incrHeld.push([n, why]), (ids) => incrStale.push([...ids].sort()));

      expect(norm(incr), `seed ${seed}: actions`).toEqual(norm(full));
      expect(incrStale.flat().sort(), `seed ${seed}: stale`).toEqual(fullStale.flat().sort());
      expect(incrHeld, `seed ${seed}: withheld`).toEqual(fullHeld);

      tally.actions += full.length;
      tally.deletes += full.filter((a) => a.type.startsWith("delete")).length;
      tally.conflicts += full.filter((a) => a.type === "conflict").length;
      tally.moves += full.filter((a) => a.type.startsWith("move")).length;
      tally.folders += full.filter((a) => a.type.endsWith("folder")).length;
    }
    // The histories must reach every kind of action, or agreement is cheap.
    for (const [k, n] of Object.entries(tally)) expect(n, k).toBeGreaterThan(5);
  }, 120_000);

  test("an empty scope plans nothing on a converged pair, whatever its size", async () => {
    const w = await converged(999, rng(999));
    const scope: IncrementalScope = {
      paths: [], trees: [], remoteFileIds: [], remoteFolders: [],
      baseAtKey: (key) => db.listFilesAtPath(w.pair.id, key),
      baseUnder: (d) => db.listFilesUnder(w.pair.id, d),
      baseFoldersUnder: (d) => db.listFoldersUnder(w.pair.id, d),
    };
    expect(await reconcileIncremental(w.pair, w.store, baseView(w.pair.id), scope)).toEqual([]);
    expect(await reconcile(w.pair, w.store, baseView(w.pair.id))).toEqual([]);
  });

  test("the mass-deletion valve divides by the whole tracked count, not the scope", async () => {
    const w = await converged(4242, rng(4242));
    // Delete one tracked file locally: one of many is far under the threshold.
    const target = w.paths[0];
    await rm(join(w.root, target));
    const held: unknown[] = [];
    const scope: IncrementalScope = {
      paths: [target], trees: [], remoteFileIds: [], remoteFolders: [],
      baseAtKey: (key) => db.listFilesAtPath(w.pair.id, key),
      baseUnder: (d) => db.listFilesUnder(w.pair.id, d),
      baseFoldersUnder: (d) => db.listFoldersUnder(w.pair.id, d),
    };
    const actions = await reconcileIncremental(w.pair, w.store, baseView(w.pair.id), scope, undefined, undefined, (n, why) => held.push([n, why]));
    expect(actions.filter((a) => a.type === "delete-remote")).toHaveLength(1);
    expect(held).toEqual([]);
  });
  test("a sync root that is gone (unmounted, trashed) plans no server deletes, full or incremental", async () => {
    const w = await converged(7070, rng(7070));
    await rm(w.root, { recursive: true, force: true });
    const scope: IncrementalScope = {
      // A few ledgered / watcher paths, well under the mass-deletion valve,
      // plus a folder subtree from an unlinkDir.
      paths: w.paths.slice(0, 3), trees: w.dirs.slice(0, 1), remoteFileIds: [], remoteFolders: [],
      baseAtKey: (key) => db.listFilesAtPath(w.pair.id, key),
      baseUnder: (d) => db.listFilesUnder(w.pair.id, d),
      baseFoldersUnder: (d) => db.listFoldersUnder(w.pair.id, d),
    };
    const full = await reconcile(w.pair, w.store, baseView(w.pair.id));
    const incr = await reconcileIncremental(w.pair, w.store, baseView(w.pair.id), scope);
    expect(full.filter((a) => a.type === "delete-remote")).toEqual([]);
    expect(incr.filter((a) => a.type === "delete-remote")).toEqual([]);
  });
});

// Review round 2, finding 1: "tracked and missing from disk" is a pending
// download, not a deletion, when the row was adopted from the listing and the
// file never came down (localMtimeMs 0).
describe("a never-downloaded row is never planned as delete-remote", () => {
  test("full walk, incremental plan and push-only plan", async () => {
    const w = await converged(4242, rng(4242));
    const [victim] = w.paths;
    const rec = db.getFileByPath(w.pair.id, victim)!;
    db.upsertFile(w.pair.id, { ...rec, localMtimeMs: 0 });
    await rm(join(w.root, victim), { force: true });
    const scope: IncrementalScope = {
      paths: [victim], trees: [], remoteFileIds: [], remoteFolders: [],
      baseAtKey: (key) => db.listFilesAtPath(w.pair.id, key),
      baseUnder: (d) => db.listFilesUnder(w.pair.id, d),
      baseFoldersUnder: (d) => db.listFoldersUnder(w.pair.id, d),
    };
    const full = await reconcile(w.pair, w.store, baseView(w.pair.id));
    const incr = await reconcileIncremental(w.pair, w.store, baseView(w.pair.id), scope);
    for (const actions of [full, incr]) {
      expect(actions.some((a) => a.type === "delete-remote")).toBe(false);
      expect(actions.some((a) => a.type === "download-new" && a.remoteFile.id === rec.remoteId)).toBe(true);
    }
    const { plan } = await import("./planner");
    const ops = plan({ local: { files: new Map(), folders: new Set() } as any, base: baseView(w.pair.id), remote: null } as any);
    expect(ops.some((o) => o.kind === "delete-remote" && o.remoteId === rec.remoteId)).toBe(false);
  });
});
