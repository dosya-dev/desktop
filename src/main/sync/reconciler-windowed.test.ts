// @vitest-environment node
//
// vitest: reconciler.ts's import graph is bundler-style (see vitest.config.ts).
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mkdir, mkdtemp, rename, rm, stat, utimes, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { SyncIndex } from "./index-db";
import { SqliteRemoteStore } from "./remote-store";
import { reconcile, reconcileWindowed, type WindowedIo } from "./reconciler";
import type { BaseView } from "./planner";
import type { RemoteFileInfo, RemoteFolderInfo, SyncAction, SyncPair } from "./types";

/**
 * Section 4 of the third resource pass: a two-way full walk is planned in
 * windows (by subtree, a folder's own files by name range) so its memory
 * follows the biggest window, not the tree. The windowed plan must be
 * EXACTLY the single-walk plan: same actions, same stale records, same
 * withheld deletions. The histories below move files from one subtree to
 * another on both sides (cross-window renames), create case twins across
 * windows, delete whole folders (the valve with FULL counts), and run with
 * budgets small enough that nearly every folder is a window of its own.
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


function ioFor(pairId: string): WindowedIo {
  return {
    baseAtKey: (key) => db.listFilesAtPath(pairId, key),
    baseUnder: (d) => db.listFilesUnder(pairId, d),
    baseFoldersUnder: (d) => db.listFoldersUnder(pairId, d),
    basePathsUnder: (d) => db.iterRelPathsUnder(pairId, d),
    baseAtKeys: (keys) => db.listFilesAtPathKeys(pairId, keys),
    baseByIds: (ids) => db.getFilesByIds(pairId, ids),
  };
}

async function both(w: World, budget: number) {
  const base = baseView(w.pair.id);
  const out = { full: { stale: [] as string[], held: [] as unknown[], coll: [] as string[], scanned: [] as boolean[] }, win: { stale: [] as string[], held: [] as unknown[], coll: [] as string[], scanned: [] as boolean[] } };
  const full = await reconcile(w.pair, w.store, base, undefined, undefined, undefined,
    (n, why) => out.full.held.push([n, why]), (ids) => out.full.stale.push(...ids),
    (g) => out.full.coll.push(...g.map((x) => x.map((m) => m.remoteId).sort().join(","))), (s) => out.full.scanned.push(s.incomplete));
  const win = await reconcileWindowed(w.pair, w.store, base, ioFor(w.pair.id), budget, undefined, undefined, undefined,
    (n, why) => out.win.held.push([n, why]), (ids) => out.win.stale.push(...ids),
    (g) => out.win.coll.push(...g.map((x) => x.map((m) => m.remoteId).sort().join(","))), (s) => out.win.scanned.push(s.incomplete));
  return { full, win, out };
}

describe("windowed full planning equals the single walk", () => {
  test("randomized local + remote histories, cross-window renames and case twins", async () => {
    const tally = { actions: 0, deletes: 0, conflicts: 0, moves: 0, folders: 0, held: 0, crossMoves: 0 };
    for (let seed = 1; seed <= 150; seed++) {
      const r = rng(seed * 7919);
      const w = await converged(seed, r);
      const exists = async (rel: string) => stat(join(w.root, rel)).then(() => true, () => false);

      // ── local changes ──
      for (let k = 0, n = Math.floor(r() * 6); k < n; k++) {
        const roll = r();
        const target = pick(r, w.paths);
        if (roll < 0.2) {
          if (await exists(target)) await touch(w, target, `edited ${seed} ${k}`);
        } else if (roll < 0.3) {
          await rm(join(w.root, target), { force: true });
        } else if (roll < 0.45) {
          const d = r() < 0.6 ? pick(r, w.dirs) : "";
          if (!d || (await exists(d))) await touch(w, `${d ? d + "/" : ""}new${seed}-${k}.txt`, `new ${k}`);
        } else if (roll < 0.6) {
          // A move into ANOTHER folder: another window.
          const d = pick(r, w.dirs);
          if (await exists(d)) {
            await rename(join(w.root, target), join(w.root, d, `moved${seed}-${k}.txt`)).catch(() => {});
            tally.crossMoves++;
          }
        } else if (roll < 0.68 && FOLDS) {
          // A local case twin of a file in another window's folder is just
          // a new name; one in the SAME folder collides on this disk.
          const leaf = target.slice(target.lastIndexOf("/") + 1);
          const to = target.slice(0, target.length - leaf.length) + leaf.toUpperCase();
          if (to !== target) await rename(join(w.root, target), join(w.root, to)).catch(() => {});
        } else if (roll < 0.76) {
          await rm(join(w.root, pick(r, w.dirs)), { recursive: true, force: true });
        } else if (roll < 0.86) {
          const d = `fresh${seed}-${k}/inner`;
          await mkdir(join(w.root, d), { recursive: true });
          await touch(w, `${d}/a.txt`, "a");
          await touch(w, `fresh${seed}-${k}/b.txt`, "bb");
        } else {
          await mkdir(join(w.root, "node_modules"), { recursive: true });
          await touch(w, "node_modules/ignored.js", "1");
        }
      }

      // ── remote changes ──
      const delta = { files: [] as RemoteFileInfo[], deletedFiles: [] as string[], deletedFolders: [] as string[], folders: [] as RemoteFolderInfo[] };
      for (let k = 0, n = Math.floor(r() * 5); k < n; k++) {
        const roll = r();
        const id = `r${Math.floor(r() * w.files.size)}`;
        const cur = w.files.get(id);
        if (roll < 0.25 && cur) {
          const next = { ...cur, updated_at: cur.updated_at + 100 + k, size_bytes: cur.size_bytes + 1, current_version: cur.current_version + 1 };
          w.files.set(id, next);
          delta.files.push(next);
        } else if (roll < 0.35 && cur) {
          w.files.delete(id);
          delta.deletedFiles.push(id);
        } else if (roll < 0.5 && cur) {
          // A server move into another folder (or the root): a cross-window rename.
          const moved = { ...cur, folder_id: r() < 0.3 ? null : pick(r, [...w.folders.keys()]), name: r() < 0.5 ? cur.name : `rmoved${k}.txt` };
          w.files.set(id, moved);
          delta.files.push(moved);
          tally.crossMoves++;
        } else if (roll < 0.62 && cur) {
          // A remote case twin of an existing name, in the same folder.
          const nid = `twin${seed}-${k}`;
          const twin = { ...cur, id: nid, name: cur.name.toUpperCase() === cur.name ? cur.name.toLowerCase() : cur.name.toUpperCase() };
          w.files.set(nid, twin);
          delta.files.push(twin);
        } else if (roll < 0.74) {
          const nid = `n${seed}-${k}`;
          const info: RemoteFileInfo = { id: nid, name: `remote${k}.txt`, folder_id: r() < 0.5 ? null : pick(r, [...w.folders.keys()]), size_bytes: 3, updated_at: 1_900_000_000, current_version: 1, mime_type: "text/plain", extension: "txt", region: "eu" };
          w.files.set(nid, info);
          delta.files.push(info);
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
      delta.folders = [...w.folders.values()];
      w.store.applyDelta(delta);

      for (const budget of [1, 2, 3, 7]) {
        const { full, win, out } = await both(w, budget);
        expect(norm(win), `seed ${seed} budget ${budget}: actions`).toEqual(norm(full));
        expect([...out.win.stale].sort(), `seed ${seed} budget ${budget}: stale`).toEqual([...out.full.stale].sort());
        expect(out.win.held, `seed ${seed} budget ${budget}: withheld`).toEqual(out.full.held);
        expect([...out.win.coll].sort(), `seed ${seed} budget ${budget}: collisions`).toEqual([...out.full.coll].sort());
        expect(out.win.scanned, `seed ${seed} budget ${budget}: scan`).toEqual(out.full.scanned);
        if (budget === 1) {
          tally.actions += full.length;
          tally.deletes += full.filter((a) => a.type.startsWith("delete")).length;
          tally.conflicts += full.filter((a) => a.type === "conflict").length;
          tally.moves += full.filter((a) => a.type.startsWith("move")).length;
          tally.folders += full.filter((a) => a.type.endsWith("folder")).length;
          tally.held += out.full.held.length;
        }
      }
    }
    for (const [k, n] of Object.entries(tally)) expect(n, k).toBeGreaterThan(k === "held" ? 0 : 5);
  }, 300_000);

  test("a mass deletion spread thin over many windows is withheld by the FULL counts", async () => {
    let checked = 0;
    for (let seed = 500; seed < 530; seed++) {
      const w = await converged(seed, rng(seed));
      if (w.paths.length <= 10) continue;
      // Every window loses a file or two; together it is most of the tree.
      for (const p of w.paths.slice(0, Math.ceil(w.paths.length * 0.7))) await rm(join(w.root, p), { force: true });
      const { full, win, out } = await both(w, 1);
      expect(out.full.held, `seed ${seed}`).toEqual([[expect.any(Number), "over-threshold"]]);
      expect(out.win.held, `seed ${seed}`).toEqual(out.full.held);
      expect(norm(win), `seed ${seed}`).toEqual(norm(full));
      expect(win.some((a: SyncAction) => a.type.startsWith("delete"))).toBe(false);
      checked++;
    }
    expect(checked).toBeGreaterThan(3);
  });

  test("an unreadable sync root withholds every deletion, windowed or not", async () => {
    const w = await converged(4242, rng(4242));
    await rm(w.root, { recursive: true, force: true });
    const { full, win, out } = await both(w, 1);
    expect(norm(win)).toEqual(norm(full));
    expect(win.some((a: SyncAction) => a.type.startsWith("delete"))).toBe(false);
    expect(out.win.scanned).toEqual([true]);
  });
});

// Review round 2, finding 2: a brand-new local subtree has no base or listed
// rows, so the two sides counted it as 0 and it became one window however
// large. It is now listed and packed into path windows of the budget.
describe("brand-new local subtrees are bounded by windows", () => {
  test("windows stay within the budget and the plan equals the single walk", async () => {
    const { planWindows } = await import("./reconciler");
    const { buildRemoteSide } = await import("./remote-side");
    for (const seed of [11, 12, 13]) {
      const w = await converged(seed, rng(seed));
      for (let d = 0; d < 3; d++) {
        await mkdir(join(w.root, `brandnew/sub${d}/deep`), { recursive: true });
        for (let i = 0; i < 6; i++) await touch(w, `brandnew/sub${d}/f${i}.txt`, `n${i}`);
        await touch(w, `brandnew/sub${d}/deep/x.txt`, "x");
      }
      await mkdir(join(w.root, "brandnew/empty"), { recursive: true });
      await mkdir(join(w.root, "brandnew/node_modules"), { recursive: true });
      await touch(w, "brandnew/node_modules/ignored.js", "1");
      const budget = 4;
      const base = baseView(w.pair.id);
      const windows = await planWindows(w.pair, w.store, buildRemoteSide(w.pair, w.store, base), base, ioFor(w.pair.id), budget);
      for (const win of windows) {
        expect(win.trees.some((t) => t === "brandnew" || t.startsWith("brandnew/"))).toBe(false);
        expect(win.paths.length).toBeLessThanOrEqual(budget);
      }
      const listed = windows.flatMap((x) => x.paths).filter((p) => p.startsWith("brandnew"));
      expect(listed).toContain("brandnew/empty");
      expect(listed.some((p) => p.includes("node_modules"))).toBe(false);
      const { full, win } = await both(w, budget);
      expect(norm(win), `seed ${seed}`).toEqual(norm(full));
      expect(win.filter((a: SyncAction) => a.type === "upload-new").length).toBeGreaterThanOrEqual(21);
    }
  });
});
