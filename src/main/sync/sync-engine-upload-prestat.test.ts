// @vitest-environment node
//
// The batched presigned door used to stat each file AFTER its PUT and write
// that as the synced state. A save during the PUT was then "synced" without
// ever being sent. The record must carry the stat from BEFORE the PUT, so a
// later scan sees the edit and re-uploads.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendFile, mkdir, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SyncEngine } from "./index";
import { NULL_ENV } from "./env-provider";
import { EMPTY_PAIR_STATE, type SyncPair } from "./types";

describe("batched upload records the pre-PUT stat", () => {
  let base: string;
  let root: string;
  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), "dosya-ul-prestat-"));
    root = join(base, "root");
    await mkdir(root);
  });
  afterEach(async () => { await rm(base, { recursive: true, force: true }); });

  it("stores the size and mtime from before the PUT, not after", async () => {
    const abs = join(root, "notes.txt");
    await writeFile(abs, "draft one");
    await utimes(abs, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
    const before = await stat(abs);

    const pair: SyncPair = {
      id: "pair", workspaceId: "ws", workspaceName: "Workspace", remoteFolderId: null,
      remoteFolderName: "Root", localPath: root, selectiveFolders: [], excludedPatterns: [],
      region: "auto", pollIntervalMs: 60_000, syncMode: "two-way",
      conflictStrategy: "keep-both", enabled: true, createdAt: Date.now(),
    };
    const files = new Map<string, any>();
    const errors = new Map<string, any>();
    // The commit loop's rows go in one index transaction (synchronous=FULL
    // makes each autocommitted row an fsync).
    let txDepth = 0;
    const depthAtUpsert: number[] = [];
    const index = {
      getError: (_p: string, path: string) => errors.get(path),
      iterErrors: () => [...errors.values()],
      upsertError: (_p: string, e: any) => { errors.set(e.filePath, e); },
      clearError: (_p: string, path: string) => { errors.delete(path); },
      getFileById: (_p: string, id: string) => files.get(id),
      getFileByPath: (_p: string, path: string) => [...files.values()].find((r) => r.localPath === path),
      getFolder: () => undefined,
      iterFiles: () => files.values(),
      countFiles: () => files.size,
      upsertFile: (_p: string, r: any) => { depthAtUpsert.push(txDepth); files.set(r.remoteId, r); },
      deleteFileById: (_p: string, id: string) => { files.delete(id); },
      transaction: (fn: () => unknown) => { txDepth++; try { return fn(); } finally { txDepth--; } },
      redoableTransaction: (fn: () => unknown) => { txDepth++; try { return fn(); } finally { txDepth--; } },
    };
    const client = {
      requestManifest: vi.fn(async () => ({
        uploads: [{ relPath: "notes.txt", fileId: "f1", r2Key: "k", name: "notes.txt", url: "https://r2.test/put", size: before.size, folderId: null, contentType: "text/plain", ext: "txt" }],
        skipped: 0,
      })),
      // The "PUT" appends to the file after sending, the way an editor's save
      // lands mid-transfer. The real client would reject; this fake resolves
      // to prove the ENGINE's bookkeeping is right regardless.
      uploadToPresignedUrl: vi.fn(async (_u: string, path: string) => { await appendFile(path, " and more"); return { md5: "abc" }; }),
      commitUploads: vi.fn(async () => ({
        committed: 1, results: new Map([["f1", { version: 1, updatedAt: 2 }]]), refused: new Map(), conflicts: new Map(),
      })),
      setFileSyncFlags: vi.fn(async () => {}),
      setFileSyncFlag: vi.fn(async () => {}),
    };
    const engine = new SyncEngine("https://example.test", { ...NULL_ENV, userDataDir: join(base, "appdata") }) as any;
    engine.started = true;
    Object.defineProperty(engine, "index", { value: index });
    engine.client = client;
    engine.emitStatus = () => {};
    engine.putPairMeta = () => {};
    const rt: any = {
      pair, state: EMPTY_PAIR_STATE(pair.id), status: "syncing", syncing: true, errorMessage: null,
      notices: new Map(), phase: null, lastProgressAt: 0, lastProgressLogAt: 0,
      totalFilesInBatch: 0, completedFilesInBatch: 0, totalBytesInBatch: 0, completedBytesInBatch: 0,
    };
    engine.runtimes.set(pair.id, rt);

    await engine.uploadSmallFiles(rt, [{ absPath: abs, relPath: "notes.txt", isNew: true, sizeBytes: before.size }], []);

    const rec = files.get("f1");
    expect(rec).toBeDefined();
    expect(rec.localSizeBytes).toBe(before.size);
    expect(rec.localMtimeMs).toBe(before.mtimeMs);
    expect(rec.contentHash).toBe("abc");
    expect(depthAtUpsert).toEqual([1]);
    // The pre-PUT stat was handed to the transport so it can refuse a torn upload.
    expect(client.uploadToPresignedUrl.mock.calls[0][4]).toEqual({ expect: { size: before.size, mtimeMs: before.mtimeMs } });
  });

  it("uploadLocalFile records the stat from before the upload, and no hash of the later edit", async () => {
    const abs = join(root, "notes.txt");
    await writeFile(abs, "draft one");
    await utimes(abs, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
    const before = await stat(abs);

    const pair: SyncPair = {
      id: "pair", workspaceId: "ws", workspaceName: "Workspace", remoteFolderId: null,
      remoteFolderName: "Root", localPath: root, selectiveFolders: [], excludedPatterns: [],
      region: "auto", pollIntervalMs: 60_000, syncMode: "two-way",
      conflictStrategy: "keep-both", enabled: true, createdAt: Date.now(),
    };
    const files = new Map<string, any>();
    const errors = new Map<string, any>();
    const index = {
      getError: (_p: string, path: string) => errors.get(path),
      iterErrors: () => [...errors.values()],
      upsertError: (_p: string, e: any) => { errors.set(e.filePath, e); },
      clearError: (_p: string, path: string) => { errors.delete(path); },
      getFileById: (_p: string, id: string) => files.get(id),
      getFileByPath: (_p: string, path: string) => [...files.values()].find((r) => r.localPath === path),
      getFolder: () => undefined,
      iterFiles: () => files.values(),
      countFiles: () => files.size,
      upsertFile: (_p: string, r: any) => { files.set(r.remoteId, r); },
      deleteFileById: (_p: string, id: string) => { files.delete(id); },
      getUploadSession: () => undefined,
      putUploadSession: () => {},
      dropUploadSession: () => {},
      pruneUploadSessions: () => 0,
      redoableTransaction: (fn: () => unknown) => fn(),
    };
    const client = {
      // The upload resolves after the user's save has landed on disk: the
      // server holds "draft one", the disk holds more.
      uploadFile: vi.fn(async (path: string) => {
        await appendFile(path, " and more");
        return { fileId: "f1", name: "notes.txt", version: 1, updatedAt: 2 };
      }),
      setFileSyncFlag: vi.fn(async () => {}),
    };
    const engine = new SyncEngine("https://example.test", { ...NULL_ENV, userDataDir: join(base, "appdata") }) as any;
    engine.started = true;
    Object.defineProperty(engine, "index", { value: index });
    engine.client = client;
    engine.emitStatus = () => {};
    engine.putPairMeta = () => {};
    engine.tryDeltaUpload = vi.fn(async () => null);
    engine.recordBlocks = vi.fn(async () => {});
    const rt: any = {
      pair, state: EMPTY_PAIR_STATE(pair.id), status: "syncing", syncing: true, errorMessage: null,
      notices: new Map(), phase: null, lastProgressAt: 0, lastProgressLogAt: 0,
      totalFilesInBatch: 0, completedFilesInBatch: 0, totalBytesInBatch: 0, completedBytesInBatch: 0,
    };
    engine.runtimes.set(pair.id, rt);

    await engine.uploadLocalFile(rt, abs, "notes.txt");

    expect(client.uploadFile).toHaveBeenCalledTimes(1);
    const rec = files.get("f1");
    expect(rec).toBeDefined();
    expect(rec.localSizeBytes).toBe(before.size);
    expect(rec.localMtimeMs).toBe(before.mtimeMs);
    // A hash of the edited bytes would let the next scan's content check
    // call the unsent edit "already synced".
    const { hashFile } = await import("./hash");
    expect(rec.contentHash).not.toBe(await hashFile(abs));
  });
});

// ── S1: a watcher-detected move must persist the new path ──
//
// The push-mode watcher path moved the server copy and then mutated a record
// object it had read from the index, never writing it back. The index kept
// the OLD path, so a new file saved at that old path later uploaded with the
// renamed file's id as existingFileId and overwrote unrelated content.
import { utimes as s1Utimes, writeFile as s1WriteFile, rename as s1Rename } from "node:fs/promises";
import { closeSyncIndex } from "./config";
import { hashFile as s1HashFile } from "./hash";

describe("push-mode watcher move", () => {
  let base: string;
  let root: string;
  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), "dosya-watch-move-"));
    root = join(base, "root");
    await mkdir(root);
  });
  afterEach(async () => {
    closeSyncIndex();
    await rm(base, { recursive: true, force: true });
  });

  it("writes the moved record, so a new file at the old path uploads as new", async () => {
    const old = new Date(1_700_000_000_000);
    await s1WriteFile(join(root, "a.txt"), "x".repeat(5000));
    await s1Utimes(join(root, "a.txt"), old, old);
    const s = await stat(join(root, "a.txt"));
    const engine = new SyncEngine("https://example.test", { ...NULL_ENV, userDataDir: join(base, "app") }) as any;
    engine.started = true;
    engine.emitStatus = () => {};
    const pair: SyncPair = {
      id: "p", workspaceId: "ws", workspaceName: "W", remoteFolderId: null, remoteFolderName: "Root",
      localPath: root, selectiveFolders: [], excludedPatterns: [], region: "auto", pollIntervalMs: 60_000,
      syncMode: "push", conflictStrategy: "keep-both", enabled: true, createdAt: 1,
    };
    const rt: any = { pair, state: EMPTY_PAIR_STATE("p"), status: "idle", syncing: false, queuedEvents: new Map(), notices: new Map(), totalFilesInBatch: 0 };
    engine.runtimes.set("p", rt);
    engine.index.upsertFile("p", {
      remoteId: "f1", remoteName: "a.txt", remoteFolderId: null, remoteSizeBytes: 5000, remoteUpdatedAt: 1, remoteVersion: 1,
      localPath: "a.txt", localSizeBytes: 5000, localMtimeMs: s.mtimeMs, syncedAt: 1, contentHash: await s1HashFile(join(root, "a.txt")),
    });
    const calls: string[] = [];
    engine.client.moveFile = async (id: string, f: any) => { calls.push(`move ${id} ${f}`); };
    engine.client.renameFile = async (id: string, n: string) => { calls.push(`rename ${id} ${n}`); };
    engine.client.deleteFile = async (id: string) => { calls.push(`delete ${id}`); };
    engine.client.setFileSyncFlag = async () => {};
    engine.tryDeltaUpload = async () => null;
    engine.recordBlocks = async () => {};

    await s1Rename(join(root, "a.txt"), join(root, "b.txt"));
    await engine.handleLocalChanges("p", [{ type: "unlink", path: join(root, "a.txt") }, { type: "add", path: join(root, "b.txt") }]);
    expect(calls).toEqual(["move f1 null", "rename f1 b.txt"]);
    expect(engine.index.getFileById("p", "f1")?.localPath).toBe("b.txt");
    expect(engine.index.getFileByPath("p", "a.txt")).toBeUndefined();

    // The user saves an unrelated new file under the old name.
    await s1WriteFile(join(root, "a.txt"), "brand new unrelated content");
    await s1Utimes(join(root, "a.txt"), old, old);
    engine.client.uploadFile = async (p: string, _ws: string, _f: any, _r: string, fileId: any) => {
      calls.push(`upload ${p.split("/").pop()} existing=${fileId}`);
      return { fileId: "f2", name: "a.txt", version: 1, updatedAt: 2 };
    };
    await engine.handleLocalChanges("p", [{ type: "add", path: join(root, "a.txt") }]);
    expect(calls.at(-1)).toBe("upload a.txt existing=null");
    expect(engine.index.getFileById("p", "f1")?.localPath).toBe("b.txt");
  });
});

// ── P2: several removed folders in one batch cost one pass ──
describe("push-mode folder deletes", () => {
  it("applies every unlinkDir in a batch with range queries and one batch delete, never reading the whole index", async () => {
    const base = await mkdtemp(join(tmpdir(), "dosya-unlinkdir-"));
    try {
      const root = join(base, "root");
      await mkdir(root);
      const engine = new SyncEngine("https://example.test", { ...NULL_ENV, userDataDir: join(base, "app") }) as any;
      engine.started = true;
      engine.emitStatus = () => {};
      const pair: SyncPair = {
        id: "p", workspaceId: "ws", workspaceName: "W", remoteFolderId: null, remoteFolderName: "Root",
        localPath: root, selectiveFolders: [], excludedPatterns: [], region: "auto", pollIntervalMs: 60_000,
        syncMode: "push", conflictStrategy: "keep-both", enabled: true, createdAt: 1,
      };
      const rt: any = { pair, state: EMPTY_PAIR_STATE("p"), status: "idle", syncing: false, queuedEvents: new Map(), notices: new Map(), totalFilesInBatch: 0 };
      engine.runtimes.set("p", rt);
      const idx = engine.index;
      const mk = (id: string, localPath: string) => idx.upsertFile("p", {
        remoteId: id, remoteName: localPath.split("/").pop(), remoteFolderId: null, remoteSizeBytes: 1, remoteUpdatedAt: 1,
        remoteVersion: 1, localPath, localSizeBytes: 1, localMtimeMs: 1, syncedAt: 1,
      });
      // Enough untouched files that two small folders stay under the valve.
      for (let i = 0; i < 40; i++) mk(`keep${i}`, `keep/${i}.txt`);
      mk("a1", "a/1.txt"); mk("a2", "a/deep/2.txt"); mk("b1", "b/1.txt");
      for (const f of ["a", "a/deep", "b"]) idx.upsertFolder("p", { remoteId: f, remoteName: f, remoteParentId: null, localPath: f, syncedAt: 1 });
      const iterFiles = vi.spyOn(idx, "iterFiles");
      const iterFolders = vi.spyOn(idx, "iterFolders");
      const batches: string[][] = [];
      engine.client.deleteFilesBatch = async (_ws: string, ids: string[]) => { batches.push([...ids].sort()); return { deleted: ids.length, deletedIds: ids }; };
      await engine.handleLocalChanges("p", [
        { type: "unlinkDir", path: join(root, "a", "deep") },
        { type: "unlinkDir", path: join(root, "a") },
        { type: "unlinkDir", path: join(root, "b") },
      ]);
      expect(batches).toEqual([["a1", "a2", "b1"]]);
      expect(iterFiles).not.toHaveBeenCalled();
      expect(iterFolders).not.toHaveBeenCalled();
      expect(idx.countFiles("p")).toBe(40);
      expect(idx.getFolder("p", "a/deep")).toBeUndefined();
      expect(idx.getFolder("p", "b")).toBeUndefined();
    } finally {
      closeSyncIndex();
      await rm(base, { recursive: true, force: true });
    }
  });
});

// ── P6: a watcher batch's uploads share a bounded pool ──
describe("push-mode watcher uploads", () => {
  it("uploads a batch of saved files concurrently, never above the transfer limit", async () => {
    const base = await mkdtemp(join(tmpdir(), "dosya-watch-pool-"));
    try {
      const root = join(base, "root");
      await mkdir(root);
      const old = new Date(1_700_000_000_000);
      for (let i = 0; i < 6; i++) {
        await writeFile(join(root, `f${i}.txt`), `body ${i}`);
        await s1Utimes(join(root, `f${i}.txt`), old, old);
      }
      const engine = new SyncEngine("https://example.test", { ...NULL_ENV, userDataDir: join(base, "app") }) as any;
      engine.started = true;
      engine.emitStatus = () => {};
      engine.config = { maxConcurrentTransfers: 2 };
      const pair: SyncPair = {
        id: "p", workspaceId: "ws", workspaceName: "W", remoteFolderId: null, remoteFolderName: "Root",
        localPath: root, selectiveFolders: [], excludedPatterns: [], region: "auto", pollIntervalMs: 60_000,
        syncMode: "push-safe", conflictStrategy: "keep-both", enabled: true, createdAt: 1,
      };
      const rt: any = { pair, state: EMPTY_PAIR_STATE("p"), status: "idle", syncing: false, queuedEvents: new Map(), notices: new Map(), totalFilesInBatch: 0 };
      engine.runtimes.set("p", rt);
      let inFlight = 0;
      let peak = 0;
      const sent: string[] = [];
      engine.uploadLocalFile = async (_rt: any, _abs: string, rel: string) => {
        inFlight++; peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 15));
        sent.push(rel);
        inFlight--;
      };
      await engine.handleLocalChanges("p", Array.from({ length: 6 }, (_, i) => ({ type: "add", path: join(root, `f${i}.txt`) })));
      expect(sent.sort()).toEqual(["f0.txt", "f1.txt", "f2.txt", "f3.txt", "f4.txt", "f5.txt"]);
      expect(peak).toBe(2);
    } finally {
      closeSyncIndex();
      await rm(base, { recursive: true, force: true });
    }
  });
});

// ── S2: updates never take the manifest's "new file" door ──
//
// /api/sync/manifest skips any folder:name:size that already exists and the
// client counted that as done. A same-size edit (found by a scan, promoted
// from check-content) went that way, so the cloud kept the stale bytes for
// good. Updates now go through the update door with existingFileId and the
// version guard; a skipped file with no base record is recorded only when the
// server's size AND hash match, and otherwise uploaded as an update.
import { createHash as s2CreateHash } from "node:crypto";
import { readFile as s2ReadFile } from "node:fs/promises";

describe("small-file uploads and the manifest", () => {
  let base: string;
  let root: string;
  let engine: any;
  let rt: any;
  const calls: string[] = [];
  beforeEach(async () => {
    calls.length = 0;
    base = await mkdtemp(join(tmpdir(), "dosya-manifest-"));
    root = join(base, "root");
    await mkdir(root);
    engine = new SyncEngine("https://example.test", { ...NULL_ENV, userDataDir: join(base, "app") });
    engine.started = true;
    engine.emitStatus = () => {};
    engine.tryDeltaUpload = async () => null;
    engine.recordBlocks = async () => {};
    const pair: SyncPair = {
      id: "p", workspaceId: "ws", workspaceName: "W", remoteFolderId: "root-folder", remoteFolderName: "Root",
      localPath: root, selectiveFolders: [], excludedPatterns: [], region: "auto", pollIntervalMs: 60_000,
      syncMode: "push", conflictStrategy: "keep-both", enabled: true, createdAt: 1,
    };
    rt = { pair, state: EMPTY_PAIR_STATE("p"), status: "syncing", syncing: true, queuedEvents: new Map(), notices: new Map(),
      totalFilesInBatch: 1, completedFilesInBatch: 0, totalBytesInBatch: 0, completedBytesInBatch: 0 };
    engine.runtimes.set("p", rt);
    engine.client.setFileSyncFlag = async () => {};
    engine.client.uploadFile = async (p: string, _ws: string, _f: any, _r: string, fileId: any, _cb: any, opts: any) => {
      calls.push(`uploadFile ${p.split("/").pop()} id=${fileId} guard=${opts?.expectedVersion ?? null}`);
      return { fileId: fileId ?? "new", name: p.split("/").pop(), version: 7, updatedAt: 9 };
    };
    engine.client.requestManifest = async (_ws: string, _f: any, _r: string, files: any[]) => {
      calls.push(`manifest ${files.map((f) => f.relPath).join(",")}`);
      return { uploads: [], skipped: files.length, refused: [] };
    };
  });
  afterEach(async () => {
    closeSyncIndex();
    await rm(base, { recursive: true, force: true });
  });

  it("sends a same-size edit of a tracked file through the update door, not the manifest", async () => {
    await writeFile(join(root, "notes.txt"), "version B");
    engine.index.upsertFile("p", {
      remoteId: "f1", remoteName: "notes.txt", remoteFolderId: "root-folder", remoteSizeBytes: 9, remoteUpdatedAt: 1,
      remoteVersion: 3, localPath: "notes.txt", localSizeBytes: 9, localMtimeMs: 1, syncedAt: 1, contentHash: "old",
    });
    const large: any[] = [];
    await engine.uploadSmallFiles(rt, [{ absPath: join(root, "notes.txt"), relPath: "notes.txt", isNew: false, sizeBytes: 9 }], large);
    await engine.uploadLargeFiles(rt, large);
    expect(calls).toEqual(["uploadFile notes.txt id=f1 guard=3"]);
    expect(engine.index.getFileById("p", "f1")?.remoteVersion).toBe(7);
  });

  it("records a skipped file with no history only when the server's size and hash match", async () => {
    await writeFile(join(root, "same.txt"), "identical");
    const sha = s2CreateHash("sha256").update(await s2ReadFile(join(root, "same.txt"))).digest("hex");
    engine.client.findFileInFolder = async () => ({ id: "srv1", name: "same.txt", size_bytes: 9, folder_id: "root-folder", updated_at: 5, current_version: 2 });
    engine.client.getFileIntegrity = async () => ({ id: "srv1", sizeBytes: 9, contentHash: sha, version: 2, updatedAt: 5 });
    const large: any[] = [];
    await engine.uploadSmallFiles(rt, [{ absPath: join(root, "same.txt"), relPath: "same.txt", isNew: true, sizeBytes: 9 }], large);
    await engine.uploadLargeFiles(rt, large);
    expect(calls).toEqual(["manifest same.txt"]);
    const rec = engine.index.getFileByPath("p", "same.txt");
    expect(rec?.remoteId).toBe("srv1");
    expect(rec?.remoteVersion).toBe(2);
  });

  it("uploads a skipped file as an update when the server's bytes differ, and never counts it as synced", async () => {
    await writeFile(join(root, "diff.txt"), "different");
    engine.client.findFileInFolder = async () => ({ id: "srv2", name: "diff.txt", size_bytes: 9, folder_id: "root-folder", updated_at: 5, current_version: 4 });
    engine.client.getFileIntegrity = async () => ({ id: "srv2", sizeBytes: 9, contentHash: "0".repeat(64), version: 4, updatedAt: 5 });
    const large: any[] = [];
    await engine.uploadSmallFiles(rt, [{ absPath: join(root, "diff.txt"), relPath: "diff.txt", isNew: true, sizeBytes: 9 }], large);
    expect(engine.index.getFileByPath("p", "diff.txt")).toBeUndefined();
    expect(rt.completedFilesInBatch).toBe(0);
    await engine.uploadLargeFiles(rt, large);
    expect(calls).toEqual(["manifest diff.txt", "uploadFile diff.txt id=srv2 guard=4"]);
    expect(engine.index.getFileByPath("p", "diff.txt")?.remoteId).toBe("srv2");
  });
});

// ── S8: an unclean committed upload is re-sent at once against the new version ──
import { UploadNotCleanError as S8Unclean } from "./remote-client";

describe("upload committed while the file was changing", () => {
  let base: string;
  let root: string;
  afterEach(async () => {
    closeSyncIndex();
    await rm(base, { recursive: true, force: true });
  });

  it("re-uploads immediately with the committed version as the guard, and records the clean result", async () => {
    base = await mkdtemp(join(tmpdir(), "dosya-unclean-"));
    root = join(base, "root");
    await mkdir(root);
    await writeFile(join(root, "doc.txt"), "v2 contents");
    const engine = new SyncEngine("https://example.test", { ...NULL_ENV, userDataDir: join(base, "app") }) as any;
    engine.started = true;
    engine.emitStatus = () => {};
    engine.tryDeltaUpload = async () => null;
    engine.recordBlocks = async () => {};
    engine.client.setFileSyncFlag = async () => {};
    const pair: SyncPair = {
      id: "p", workspaceId: "ws", workspaceName: "W", remoteFolderId: null, remoteFolderName: "Root",
      localPath: root, selectiveFolders: [], excludedPatterns: [], region: "auto", pollIntervalMs: 60_000,
      syncMode: "push", conflictStrategy: "keep-both", enabled: true, createdAt: 1,
    };
    const rt: any = { pair, state: EMPTY_PAIR_STATE("p"), status: "idle", syncing: false, notices: new Map(), totalFilesInBatch: 0 };
    engine.runtimes.set("p", rt);
    engine.index.upsertFile("p", {
      remoteId: "f1", remoteName: "doc.txt", remoteFolderId: null, remoteSizeBytes: 2, remoteUpdatedAt: 1, remoteVersion: 3,
      localPath: "doc.txt", localSizeBytes: 2, localMtimeMs: 1, syncedAt: 1,
    });
    const guards: (number | null)[] = [];
    engine.client.uploadFile = async (_p: string, _w: string, _f: any, _r: string, id: string, _cb: any, opts: any) => {
      guards.push(opts.expectedVersion);
      if (guards.length === 1) throw new S8Unclean("File changed during upload", { fileId: id, version: 4, updatedAt: 10 });
      return { fileId: id, name: "doc.txt", version: 5, updatedAt: 11 };
    };
    await engine.uploadLocalFile(rt, join(root, "doc.txt"), "doc.txt");
    expect(guards).toEqual([3, 4]);
    expect(engine.index.getFileById("p", "f1")).toMatchObject({ remoteVersion: 5, remoteUpdatedAt: 11 });
  });

  // Fuzz seed 9 (2026-12-28): the file was deleted between the unclean commit
  // and the re-send. The server held a copy nobody had a row for, so both
  // devices downloaded it back. The row is now written from the commit, and
  // the next scan turns the missing file into a server-side trash.
  it("records the committed copy when the file is gone before the re-send, so the next scan trashes it", async () => {
    base = await mkdtemp(join(tmpdir(), "dosya-unclean-gone-"));
    root = join(base, "root");
    await mkdir(root);
    await writeFile(join(root, "new.txt"), "first contents");
    const engine = new SyncEngine("https://example.test", { ...NULL_ENV, userDataDir: join(base, "app") }) as any;
    engine.started = true;
    engine.emitStatus = () => {};
    engine.tryDeltaUpload = async () => null;
    engine.recordBlocks = async () => {};
    engine.client.setFileSyncFlag = async () => {};
    const pair: SyncPair = {
      id: "p", workspaceId: "ws", workspaceName: "W", remoteFolderId: null, remoteFolderName: "Root",
      localPath: root, selectiveFolders: [], excludedPatterns: [], region: "auto", pollIntervalMs: 60_000,
      syncMode: "push", conflictStrategy: "keep-both", enabled: true, createdAt: 1,
    };
    const rt: any = { pair, state: EMPTY_PAIR_STATE("p"), status: "idle", syncing: false, notices: new Map(), totalFilesInBatch: 0 };
    engine.runtimes.set("p", rt);
    let uploads = 0;
    engine.client.uploadFile = async () => {
      uploads++;
      await rm(join(root, "new.txt")); // the user deletes it while the server commits the torn copy
      throw new S8Unclean("File changed during upload", { fileId: "srv-new", version: 1, updatedAt: 10 });
    };
    await engine.uploadLocalFile(rt, join(root, "new.txt"), "new.txt");
    expect(uploads).toBe(1); // no second send of a file that is gone
    expect(engine.index.getFileById("p", "srv-new")).toMatchObject({ localPath: "new.txt", remoteVersion: 1, remoteUpdatedAt: 10 });
    expect(engine.index.getError("p", "new.txt")).toBeUndefined();
  });
});

// ── 11: a failed commit is ledgered per file ──
describe("commit failure after the presigned PUTs", () => {
  it("gives every file in the chunk an error row instead of only a console line", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dosya-commit-fail-"));
    try {
      const root = join(dir, "root");
      await mkdir(root);
      await writeFile(join(root, "a.txt"), "aaa");
      const errors = new Map<string, any>();
      const index = {
        getError: (_p: string, path: string) => errors.get(path),
        upsertError: (_p: string, e: any) => { errors.set(e.filePath, e); },
        clearError: (_p: string, path: string) => { errors.delete(path); },
        getFileByPath: () => undefined,
        getFolder: () => undefined,
        upsertFile: () => { throw new Error("nothing may be recorded"); },
        transaction: (fn: () => unknown) => fn(),
        redoableTransaction: (fn: () => unknown) => fn(),
      };
      const engine = new SyncEngine("https://example.test", { ...NULL_ENV, userDataDir: join(dir, "app") }) as any;
      engine.started = true;
      Object.defineProperty(engine, "index", { value: index });
      engine.emitStatus = () => {};
      engine.client = {
        requestManifest: async () => ({ uploads: [{ relPath: "a.txt", fileId: "f1", r2Key: "k", name: "a.txt", url: "u", size: 3, folderId: null, contentType: "text/plain", ext: "txt" }], skipped: 0, refused: [] }),
        uploadToPresignedUrl: async () => ({ md5: "m" }),
        commitUploads: async () => { throw new Error("commit 500"); },
      };
      const pair: SyncPair = {
        id: "p", workspaceId: "ws", workspaceName: "W", remoteFolderId: null, remoteFolderName: "Root",
        localPath: root, selectiveFolders: [], excludedPatterns: [], region: "auto", pollIntervalMs: 60_000,
        syncMode: "push", conflictStrategy: "keep-both", enabled: true, createdAt: 1,
      };
      const rt: any = { pair, state: EMPTY_PAIR_STATE("p"), status: "syncing", syncing: true, notices: new Map(),
        totalFilesInBatch: 1, completedFilesInBatch: 0, totalBytesInBatch: 0, completedBytesInBatch: 0 };
      engine.runtimes.set("p", rt);
      await engine.uploadSmallFiles(rt, [{ absPath: join(root, "a.txt"), relPath: "a.txt", isNew: true, sizeBytes: 3 }], []);
      expect(errors.get("a.txt")?.error).toMatch(/not saved on the server: commit 500/);
      expect(rt.completedFilesInBatch).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// ── P7 / 14: a queued batch's content checks run together ──
describe("queued content checks", () => {
  it("hashes the whole batch in one pool, writes outcomes in one transaction, and sweeps done ops while running", async () => {
    const base = await mkdtemp(join(tmpdir(), "dosya-check-batch-"));
    try {
      const root = join(base, "root");
      await mkdir(root);
      const engine = new SyncEngine("https://example.test", { ...NULL_ENV, userDataDir: join(base, "app") }) as any;
      engine.started = true;
      engine.emitStatus = () => {};
      const pair: SyncPair = {
        id: "p", workspaceId: "ws", workspaceName: "W", remoteFolderId: null, remoteFolderName: "Root",
        localPath: root, selectiveFolders: [], excludedPatterns: [], region: "auto", pollIntervalMs: 60_000,
        syncMode: "push", conflictStrategy: "keep-both", enabled: true, createdAt: 1,
      };
      const rt: any = { pair, state: EMPTY_PAIR_STATE("p"), status: "syncing", syncing: true, queuedEvents: new Map(), notices: new Map(),
        totalFilesInBatch: 0, completedFilesInBatch: 0, totalBytesInBatch: 0, completedBytesInBatch: 0 };
      engine.runtimes.set("p", rt);
      const idx = engine.index;
      const { hashFile } = await import("./hash");
      for (const [name, body, same] of [["a.txt", "aaaa", true], ["b.txt", "bbbb", true], ["c.txt", "cccc", false]] as const) {
        await writeFile(join(root, name), body);
        idx.upsertFile("p", {
          remoteId: `id-${name}`, remoteName: name, remoteFolderId: null, remoteSizeBytes: 4, remoteUpdatedAt: 1, remoteVersion: 1,
          localPath: name, localSizeBytes: 4, localMtimeMs: 1, syncedAt: 1, contentHash: same ? await hashFile(join(root, name)) : "stale",
        });
      }
      idx.enqueueOps("p", ["a.txt", "b.txt", "c.txt"].map((relPath) => ({
        kind: "check-content", payload: { kind: "check-content", relPath, sizeBytes: 4, baseRemoteId: `id-${relPath}` },
      })), Date.now());
      const batch = idx.popPendingOps("p", 10, Date.now());
      const hashCalls: number[] = [];
      const realHash = engine.hashCandidates.bind(engine);
      engine.hashCandidates = (r: any, needs: any[], out: any[]) => { hashCalls.push(needs.length); return realHash(r, needs, out); };
      const uploaded: string[] = [];
      engine.uploadSmallFiles = async (_rt: any, small: any[]) => { uploaded.push(...small.map((f) => f.relPath)); };
      engine.uploadLargeFiles = async () => {};
      // Count only outermost transactions (completeOp nests one inside).
      let topLevel = 0;
      const realTx = idx.transaction.bind(idx);
      idx.transaction = (fn: () => unknown) => { if ((idx as any).txDepth === 0) topLevel++; return realTx(fn); };
      await engine.executeQueuedOps(rt, batch);
      expect(hashCalls).toEqual([3]);
      expect(uploaded).toEqual(["c.txt"]);
      expect(idx.getFileById("p", "id-a.txt").localMtimeMs).not.toBe(1);
      expect(idx.countOpsByState("p", "done")).toBe(3);
      expect(topLevel).toBeLessThanOrEqual(2); // check outcomes + the closing completions
      // Old done rows are swept by the running engine, not only at start.
      engine.lastOpsSweepAt = 0;
      const sweep = vi.spyOn(idx, "sweepDoneOps");
      engine.maybeSweepDoneOps(Date.now());
      engine.maybeSweepDoneOps(Date.now());
      expect(sweep).toHaveBeenCalledTimes(1);
    } finally {
      closeSyncIndex();
      await rm(base, { recursive: true, force: true });
    }
  });
});

// ── Review round 1: a watcher unlink is re-checked before a server delete ──
import { rename as r1Rename } from "node:fs/promises";
import { FOLDS_CASE as R1_FOLDS_CASE } from "./case-collisions";

describe("push-mode unlink re-check", () => {
  let base: string;
  let root: string;
  let engine: any;
  let calls: string[];
  const old = new Date(1_700_000_000_000);

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), "dosya-unlink-recheck-"));
    root = join(base, "root");
    await mkdir(root);
    engine = new SyncEngine("https://example.test", { ...NULL_ENV, userDataDir: join(base, "app") }) as any;
    engine.started = true;
    engine.emitStatus = () => {};
    engine.log = () => {};
    engine.unlinkSettleMs = 20;
    const pair: SyncPair = {
      id: "p", workspaceId: "ws", workspaceName: "W", remoteFolderId: null, remoteFolderName: "Root",
      localPath: root, selectiveFolders: [], excludedPatterns: [], region: "auto", pollIntervalMs: 60_000,
      syncMode: "push", conflictStrategy: "keep-both", enabled: true, createdAt: 1,
    };
    engine.runtimes.set("p", { pair, state: EMPTY_PAIR_STATE("p"), status: "idle", syncing: false, queuedEvents: new Map(), notices: new Map(), totalFilesInBatch: 0 });
    calls = [];
    engine.client.deleteFile = async (id: string) => { calls.push(`delete ${id}`); };
    engine.client.deleteFilesBatch = async (_ws: string, ids: string[]) => { calls.push(`batch-delete ${ids.join(",")}`); return { deleted: ids.length, deletedIds: ids }; };
    engine.client.renameFile = async (id: string, n: string) => { calls.push(`rename ${id} ${n}`); };
    engine.client.moveFile = async (id: string, f: any) => { calls.push(`move ${id} ${f}`); };
    engine.client.getFileIntegrity = async () => null;
    engine.uploadLocalFile = async (_rt: any, _abs: string, rel: string) => { calls.push(`upload ${rel}`); };
  });
  afterEach(async () => {
    closeSyncIndex();
    await rm(base, { recursive: true, force: true });
  });

  async function track(id: string, relPath: string, body = "tracked body"): Promise<void> {
    await mkdir(join(root, relPath, ".."), { recursive: true });
    await s1WriteFile(join(root, relPath), body);
    await s1Utimes(join(root, relPath), old, old);
    const s = await stat(join(root, relPath));
    engine.index.upsertFile("p", {
      remoteId: id, remoteName: relPath.split("/").pop(), remoteFolderId: null, remoteSizeBytes: s.size, remoteUpdatedAt: 1,
      remoteVersion: 1, localPath: relPath, localSizeBytes: s.size, localMtimeMs: s.mtimeMs, syncedAt: 1,
    });
  }

  it("an editor save whose recreate fell in a later batch is an update, not a delete", async () => {
    await track("f1", "notes.txt");
    // The editor's unlink reached this batch; its recreate already happened.
    await s1WriteFile(join(root, "notes.txt"), "tracked body, edited");
    await engine.handleLocalChanges("p", [{ type: "unlink", path: join(root, "notes.txt") }]);
    expect(calls).toEqual(["upload notes.txt"]);
    expect(engine.index.getFileById("p", "f1")).toBeTruthy();
  });

  it("a file that is really gone is still deleted on the server", async () => {
    await track("f1", "notes.txt");
    await rm(join(root, "notes.txt"));
    await engine.handleLocalChanges("p", [{ type: "unlink", path: join(root, "notes.txt") }]);
    expect(calls).toEqual(["delete f1"]);
    expect(engine.index.getFileById("p", "f1")).toBeUndefined();
  });

  it("deletes nothing when the sync root itself is gone", async () => {
    await track("f1", "notes.txt");
    await rm(root, { recursive: true, force: true });
    await engine.handleLocalChanges("p", [{ type: "unlink", path: join(root, "notes.txt") }]);
    expect(calls).toEqual([]);
    expect(engine.runtimes.get("p").status).toBe("error");
    expect(engine.index.getFileById("p", "f1")).toBeTruthy();
  });

  it.runIf(R1_FOLDS_CASE)("a case-only rename renames on the server, never deletes", async () => {
    await track("f1", "Foo.txt", "small"); // under the size move detection trusts
    await r1Rename(join(root, "Foo.txt"), join(root, "foo.txt"));
    await engine.handleLocalChanges("p", [
      { type: "unlink", path: join(root, "Foo.txt") },
      { type: "add", path: join(root, "foo.txt") },
    ]);
    expect(calls).toEqual(["rename f1 foo.txt"]);
    expect(engine.index.getFileById("p", "f1")?.localPath).toBe("foo.txt");
  });

  it.runIf(R1_FOLDS_CASE)("an edit of the same size that came with a case-only rename is still sent", async () => {
    await track("f1", "Foo.txt");
    await r1Rename(join(root, "Foo.txt"), join(root, "foo.txt"));
    await s1WriteFile(join(root, "foo.txt"), "edited body!");
    await engine.handleLocalChanges("p", [
      { type: "unlink", path: join(root, "Foo.txt") },
      { type: "add", path: join(root, "foo.txt") },
    ]);
    expect(calls).toEqual(["rename f1 foo.txt", "upload foo.txt"]);
  });

  it.runIf(R1_FOLDS_CASE)("a folder case-only rename deletes nothing", async () => {
    await track("f1", "Dir/x.txt");
    await track("f2", "Dir/y.txt");
    engine.index.upsertFolder("p", { remoteId: "d", remoteName: "Dir", remoteParentId: null, localPath: "Dir", syncedAt: 1 });
    await r1Rename(join(root, "Dir"), join(root, "dir"));
    await engine.handleLocalChanges("p", [
      { type: "unlinkDir", path: join(root, "Dir") },
      { type: "unlink", path: join(root, "Dir", "x.txt") },
      { type: "unlink", path: join(root, "Dir", "y.txt") },
      { type: "addDir", path: join(root, "dir") },
      { type: "add", path: join(root, "dir", "x.txt") },
      { type: "add", path: join(root, "dir", "y.txt") },
    ]);
    expect(calls.filter((c) => c.includes("delete"))).toEqual([]);
    expect(engine.index.countFiles("p")).toBe(2);
  });
});

// ── Review round 1: no upload path follows a symlink ──
import { symlink as r1Symlink } from "node:fs/promises";

describe("symlinks and the upload paths", () => {
  let base: string;
  let root: string;
  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), "dosya-symlink-up-"));
    root = join(base, "root");
    await mkdir(root);
    await mkdir(join(base, "outside"));
    await writeFile(join(base, "outside", "secret.txt"), "not in the sync root");
  });
  afterEach(async () => {
    closeSyncIndex();
    await rm(base, { recursive: true, force: true });
  });

  it.skipIf(process.platform === "win32")("a watcher add for a symlink, or a path through one, uploads nothing", async () => {
    await r1Symlink(join(base, "outside", "secret.txt"), join(root, "link.txt"));
    await r1Symlink(join(base, "outside"), join(root, "linkdir"));
    const engine = new SyncEngine("https://example.test", { ...NULL_ENV, userDataDir: join(base, "app") }) as any;
    engine.started = true;
    engine.emitStatus = () => {};
    engine.log = () => {};
    const pair: SyncPair = {
      id: "p", workspaceId: "ws", workspaceName: "W", remoteFolderId: null, remoteFolderName: "Root",
      localPath: root, selectiveFolders: [], excludedPatterns: [], region: "auto", pollIntervalMs: 60_000,
      syncMode: "push-safe", conflictStrategy: "keep-both", enabled: true, createdAt: 1,
    };
    const rt: any = { pair, state: EMPTY_PAIR_STATE("p"), status: "idle", syncing: false, queuedEvents: new Map(), notices: new Map(), totalFilesInBatch: 0 };
    engine.runtimes.set("p", rt);
    const sent: string[] = [];
    engine.tryDeltaUpload = async () => null;
    engine.client.uploadFile = async (p: string) => { sent.push(p); return { fileId: "x", name: "x", version: 1, updatedAt: 1 }; };
    engine.client.setFileSyncFlag = async () => {};
    await engine.uploadLocalFile(rt, join(root, "link.txt"), "link.txt");
    await engine.uploadLocalFile(rt, join(root, "linkdir", "secret.txt"), "linkdir/secret.txt");
    expect(sent).toEqual([]);
  });
});
