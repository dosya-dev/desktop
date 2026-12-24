// @vitest-environment node
//
// vitest: SyncEngine (index.ts) cannot load under node:test (see vitest.config.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { SyncIndex } from "./index-db";
import { SyncEngine, unwatchedWalkIntervalMs } from "./index";
import { NULL_ENV } from "./env-provider";
import { SqliteRemoteStore } from "./remote-store";
import { EMPTY_PAIR_STATE, type RemoteFileInfo, type SyncPair } from "./types";

/**
 * When a store-backed two-way pair walks the whole tree and when it plans
 * only what changed. The walk is observable as lastFullLocalScanAt moving.
 */
describe("two-way incremental planning in the engine", () => {
  let directory: string;
  let root: string;
  let index: SyncIndex;
  let pair: SyncPair;
  let file: RemoteFileInfo;
  let engine: any;
  let rt: any;
  let store: SqliteRemoteStore;
  let planned: string[][];
  let failNext: Error | null;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "dosya-engine-incr-"));
    root = join(directory, "files");
    await mkdir(root);
    await writeFile(join(root, "notes.txt"), "original version");
    const local = await stat(join(root, "notes.txt"));
    index = SyncIndex.open(join(directory, "index.db"));
    pair = {
      id: "pair", workspaceId: "ws", workspaceName: "Samples", remoteFolderId: "folder", remoteFolderName: "Samples",
      localPath: root, selectiveFolders: [], excludedPatterns: [], region: "auto", pollIntervalMs: 30000,
      syncMode: "two-way", conflictStrategy: "keep-both", enabled: true, createdAt: 1,
    };
    file = {
      id: "file", name: "notes.txt", folder_id: "folder", size_bytes: local.size, mime_type: "text/plain",
      extension: "txt", region: "auto", updated_at: 100, current_version: 1,
    };
    index.upsertFile(pair.id, {
      remoteId: file.id, remoteName: file.name, remoteFolderId: file.folder_id, remoteSizeBytes: file.size_bytes,
      remoteUpdatedAt: file.updated_at, remoteVersion: 1, localPath: "notes.txt", localSizeBytes: local.size,
      localMtimeMs: local.mtimeMs, syncedAt: 1,
    });
    store = new SqliteRemoteStore(index, pair.id, "folder");
    store.beginFull();
    store.fullFolders([]);
    store.fullFilesPage([file]);
    store.endFull();

    engine = new SyncEngine("https://example.test", { ...NULL_ENV, userDataDir: join(directory, "appdata") });
    Object.defineProperty(engine, "index", { value: index });
    engine.started = true;
    engine.emitStatus = () => {};
    engine.log = () => {};
    engine.flushSyncFlags = async () => {};
    planned = [];
    failNext = null;
    engine.executeActions = async (_rt: unknown, actions: { type: string }[]) => {
      planned.push(actions.map((a) => a.type));
      if (failNext) { const e = failNext; failNext = null; throw e; }
    };
    rt = {
      pair, state: EMPTY_PAIR_STATE(pair.id), status: "idle", notices: new Map(), syncing: false,
      localDirty: true, lastFullLocalScanAt: 0, queuedSync: false,
      watcher: { isWatching: () => true, isDegraded: () => false },
      poller: { isStoreBacked: () => true, remoteStore: () => store, triggerNow: () => {}, setAppVisible: () => {} },
    };
    engine.runtimes.set(pair.id, rt);
  });

  afterEach(async () => {
    index.close();
    await rm(directory, { recursive: true, force: true });
  });

  it("walks first, then plans a watcher batch without walking", async () => {
    await engine.runReconcile(pair.id, store);
    const firstWalk = rt.lastFullLocalScanAt;
    expect(firstWalk).toBeGreaterThan(0);
    expect(rt.localDirty).toBe(false);
    expect(store.allDirty()).toBe(false); // the full plan consumed the first listing

    await writeFile(join(root, "notes.txt"), "a longer local revision");
    engine.notePendingPaths(rt, [{ type: "change", path: join(root, "notes.txt") }]);
    await engine.runReconcile(pair.id, store);
    expect(planned.at(-1)).toEqual(["upload-update"]);
    expect(rt.lastFullLocalScanAt).toBe(firstWalk); // no walk
    expect(rt.pendingPaths.size).toBe(0);
  });

  it("does not see an unreported file until Sync now walks the tree", async () => {
    await engine.runReconcile(pair.id, store);
    await writeFile(join(root, "unreported.txt"), "never told the watcher");
    await engine.runReconcile(pair.id, store);
    expect(planned.at(-1)).toEqual([]);
    engine.syncNow(pair.id);
    expect(rt.localDirty).toBe(true);
    await engine.runReconcile(pair.id, store);
    expect(planned.at(-1)).toEqual(["upload-new"]);
  });

  it("plans a remote change from the store's change set and consumes it on success", async () => {
    await engine.runReconcile(pair.id, store);
    store.applyDelta({ files: [{ ...file, updated_at: 200, size_bytes: 3, current_version: 2 }], deletedFiles: [], deletedFolders: [], folders: [] });
    expect(store.changeCount()).toBe(1);
    await engine.runReconcile(pair.id, store);
    expect(planned.at(-1)).toEqual(["download-update"]);
    expect(store.changeCount()).toBe(0);
  });

  it("a failed incremental cycle keeps its paths and walks next time", async () => {
    await engine.runReconcile(pair.id, store);
    await writeFile(join(root, "notes.txt"), "edited");
    engine.notePendingPaths(rt, [{ type: "change", path: join(root, "notes.txt") }]);
    store.applyDelta({ files: [{ ...file, name: "renamed.txt" }], deletedFiles: [], deletedFolders: [], folders: [] });
    failNext = new Error("disk went away");
    await engine.runReconcile(pair.id, store);
    expect(rt.localDirty).toBe(true);
    expect([...rt.pendingPaths.keys()]).toEqual(["notes.txt"]);
    expect(store.changeCount()).toBe(1);
  });

  // Each walk is told by its stamp moving off a marker set just before it,
  // never by comparing two walks' stamps: two walks can land in the same
  // millisecond (a full vitest run on a loaded machine did), and the clock
  // is frozen here so they always do.
  it("an overflowing batch or a degraded watcher means a walk", async () => {
    const frozen = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(frozen);
    try {
      await engine.runReconcile(pair.id, store);
      const events = Array.from({ length: 20_001 }, (_, i) => ({ type: "add", path: join(root, `f${i}`) }));
      engine.notePendingPaths(rt, events);
      expect(rt.localDirty).toBe(true);
      expect(rt.pendingPaths.size).toBe(0);
      // A walk a second ago: only the overflow can make this pass walk.
      rt.lastFullLocalScanAt = frozen - 1000;
      await engine.runReconcile(pair.id, store);
      expect(rt.lastFullLocalScanAt).toBe(frozen);
      rt.watcher = { isWatching: () => true, isDegraded: () => true };
      rt.lastFullLocalScanAt = frozen - 16 * 60_000;
      await engine.runReconcile(pair.id, store);
      expect(rt.lastFullLocalScanAt).toBe(frozen);
    } finally {
      clock.mockRestore();
    }
  });

  it("walks an unwatched tree less often over time: 15, 30, then 60 minutes; 2 h while hidden", async () => {
    expect([0, 1, 2, 3, 9].map((n) => unwatchedWalkIntervalMs(n, true) / 60_000)).toEqual([15, 30, 60, 60, 60]);
    expect(unwatchedWalkIntervalMs(0, false)).toBe(2 * 60 * 60_000);
    await engine.runReconcile(pair.id, store); // the first walk
    rt.watcher = { isWatching: () => true, isDegraded: () => true };
    const walkAgo = async (minutes: number) => {
      rt.lastFullLocalScanAt = Date.now() - minutes * 60_000;
      const before = rt.lastFullLocalScanAt;
      await engine.runReconcile(pair.id, store);
      return rt.lastFullLocalScanAt !== before;
    };
    expect(await walkAgo(14)).toBe(false);
    expect(await walkAgo(16)).toBe(true);  // 1st unwatched walk
    expect(await walkAgo(16)).toBe(false); // now 30 minutes
    expect(await walkAgo(31)).toBe(true);
    expect(await walkAgo(45)).toBe(false); // now an hour
    expect(await walkAgo(61)).toBe(true);
    // Live watching back: the backoff starts over.
    rt.watcher = { isWatching: () => true, isDegraded: () => false };
    await engine.runReconcile(pair.id, store);
    expect(rt.unwatchedWalks).toBe(0);
  });

  it("the safety walk runs once per session while hidden", async () => {
    await engine.runReconcile(pair.id, store);
    engine.setAppVisible(false);
    rt.lastFullLocalScanAt = Date.now() - 7 * 60 * 60_000;
    await engine.runReconcile(pair.id, store);
    const walked = rt.lastFullLocalScanAt;
    expect(Date.now() - walked).toBeLessThan(60_000);
    rt.lastFullLocalScanAt = Date.now() - 7 * 60 * 60_000;
    const stale = rt.lastFullLocalScanAt;
    await engine.runReconcile(pair.id, store);
    expect(rt.lastFullLocalScanAt).toBe(stale); // spent for this session
    engine.setAppVisible(true);
    await engine.runReconcile(pair.id, store);
    expect(rt.lastFullLocalScanAt).toBeGreaterThan(stale);
  });
});

/**
 * Review round 1 (2026-11-28): state that a plan must never be made from,
 * and state a pause must not lose. Twenty tracked files so a handful of
 * deletes stays under the mass-deletion valve, as a real one would.
 */
describe("two-way cycles and an unavailable root or a paused watcher", () => {
  let directory: string;
  let root: string;
  let index: SyncIndex;
  let pair: SyncPair;
  let engine: any;
  let rt: any;
  let store: SqliteRemoteStore;
  let planned: string[][];

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "dosya-engine-root-"));
    root = join(directory, "files");
    await mkdir(root);
    index = SyncIndex.open(join(directory, "index.db"));
    pair = {
      id: "pair", workspaceId: "ws", workspaceName: "S", remoteFolderId: "folder", remoteFolderName: "S",
      localPath: root, selectiveFolders: [], excludedPatterns: [], region: "auto", pollIntervalMs: 30000,
      syncMode: "two-way", conflictStrategy: "keep-both", enabled: true, createdAt: 1,
    };
    const files: RemoteFileInfo[] = [];
    for (let i = 0; i < 20; i++) {
      const name = `n${i}.txt`;
      await writeFile(join(root, name), `v${i}`);
      const st = await stat(join(root, name));
      const f: RemoteFileInfo = {
        id: `id${i}`, name, folder_id: "folder", size_bytes: st.size, mime_type: "text/plain",
        extension: "txt", region: "auto", updated_at: 100, current_version: 1,
      };
      files.push(f);
      index.upsertFile(pair.id, {
        remoteId: f.id, remoteName: name, remoteFolderId: "folder", remoteSizeBytes: st.size, remoteUpdatedAt: 100,
        remoteVersion: 1, localPath: name, localSizeBytes: st.size, localMtimeMs: st.mtimeMs, syncedAt: 1,
      });
    }
    store = new SqliteRemoteStore(index, pair.id, "folder");
    store.beginFull();
    store.fullFolders([]);
    store.fullFilesPage(files);
    store.endFull();
    engine = new SyncEngine("https://example.test", { ...NULL_ENV, userDataDir: join(directory, "appdata") });
    Object.defineProperty(engine, "index", { value: index });
    engine.started = true;
    engine.emitStatus = () => {};
    engine.log = () => {};
    engine.flushSyncFlags = async () => {};
    planned = [];
    engine.executeActions = async (_rt: unknown, actions: any[]) => {
      planned.push(actions.map((a) => `${a.type}:${a.record?.localPath ?? ""}`));
    };
    rt = {
      pair, state: EMPTY_PAIR_STATE(pair.id), status: "idle", notices: new Map(), syncing: false,
      localDirty: true, lastFullLocalScanAt: 0, queuedSync: false,
      watcher: { isWatching: () => true, isDegraded: () => false, stop: async () => {}, start: () => {} },
      poller: { isStoreBacked: () => true, remoteStore: () => store, triggerNow: () => {}, setAppVisible: () => {}, stop: () => {}, start: () => {} },
    };
    engine.runtimes.set(pair.id, rt);
  });

  afterEach(async () => {
    index.close();
    await rm(directory, { recursive: true, force: true });
  });

  it("plans nothing, incremental or full, while the sync root is unmounted", async () => {
    await engine.runReconcile(pair.id, store);
    expect(planned).toEqual([[]]);
    // Two files on the error ledger: an incremental cycle re-plans them.
    for (const p of ["n1.txt", "n2.txt"]) {
      index.upsertError(pair.id, { filePath: p, error: "HTTP 500", retryCount: 1, lastAttemptAt: 1, permanent: false });
    }
    engine.notePendingPaths(rt, [{ type: "unlink", path: join(root, "n3.txt") }]);
    await rm(root, { recursive: true, force: true });

    await engine.runReconcile(pair.id, store); // incremental
    expect(planned).toHaveLength(1);
    expect(rt.status).toBe("error");
    expect(rt.errorMessage).toContain("Sync folder not found");
    expect(rt.localDirty).toBe(true);

    await engine.runReconcile(pair.id, store); // full
    expect(planned).toHaveLength(1);

    // Plugged back in: the next cycle runs and deletes nothing.
    await mkdir(root);
    for (let i = 0; i < 20; i++) await writeFile(join(root, `n${i}.txt`), `v${i}`);
    await engine.runReconcile(pair.id, store);
    expect(planned).toHaveLength(2);
    expect(planned[1].filter((a) => a.startsWith("delete-remote"))).toEqual([]);
    expect(rt.status).toBe("idle");
  });

  it("the delete-remote executor re-checks the root and the file right before deleting", async () => {
    const real = Object.getPrototypeOf(engine).executeActions.bind(engine);
    const deleted: string[] = [];
    engine.client = { deleteFile: async (id: string) => { deleted.push(id); } };
    const del = (i: number) => ({
      type: "delete-remote", remoteId: `id${i}`, record: index.getFileById(pair.id, `id${i}`),
    });
    // n4 is back on disk (an editor save after the plan): kept. n5 is gone: deleted.
    await rm(join(root, "n5.txt"));
    await real(rt, [del(4), del(5)]);
    expect(deleted).toEqual(["id5"]);
    expect(index.getFileById(pair.id, "id4")).toBeTruthy();

    // The root vanishes after the plan: the batch stops before any delete.
    await rm(root, { recursive: true, force: true });
    await expect(real(rt, [del(6), del(7)])).rejects.toThrow(/Sync folder not found/);
    expect(deleted).toEqual(["id5"]);
  });

  it("a rate-limit pause from the poller walks the tree on resume", async () => {
    await engine.runReconcile(pair.id, store);
    const walked = rt.lastFullLocalScanAt;
    engine.runInitialScan = async () => {};
    await engine.pauseForRateLimit(rt, 10); // the poller's error path
    await rm(join(root, "n5.txt")); // unseen: the watcher is stopped
    await new Promise((r) => setTimeout(r, 1_100)); // the resume timer
    expect(rt.status).toBe("idle");
    await engine.runReconcile(pair.id, store);
    expect(rt.lastFullLocalScanAt).toBeGreaterThan(walked);
    expect(planned.at(-1)).toContain("delete-remote:n5.txt");
  }, 5000);
  it("a download that landed but was never recorded is adopted, not raised as a conflict", async () => {
    await engine.runReconcile(pair.id, store);
    engine.executeActions = Object.getPrototypeOf(engine).executeActions.bind(engine);
    // The crash: version 2 was renamed into place, flushLanded never ran.
    const body = "version two from the server";
    await writeFile(join(root, "n0.txt"), body);
    const sha256 = createHash("sha256").update(body).digest("hex");
    store.applyDelta({
      files: [{ id: "id0", name: "n0.txt", folder_id: "folder", size_bytes: body.length, mime_type: "text/plain", extension: "txt", region: "auto", updated_at: 200, current_version: 2 }],
      deletedFiles: [], deletedFolders: [], folders: [],
    });
    engine.client = {
      getFileIntegrity: async () => ({ id: "id0", sizeBytes: body.length, contentHash: sha256, version: 2, updatedAt: 200 }),
    };
    const raised: unknown[] = [];
    engine.raiseConflict = async (_rt: unknown, c: unknown) => { raised.push(c); };
    engine.syncNow(pair.id); // a full walk, as the restart after a crash does
    await engine.runReconcile(pair.id, store);
    expect(raised).toEqual([]);
    const rec = index.getFileById(pair.id, "id0");
    expect(rec?.remoteVersion).toBe(2);
    expect(rec?.localSizeBytes).toBe(body.length);
    // Different bytes are still a conflict.
    await writeFile(join(root, "n0.txt"), "edited here, same length!!!");
    store.applyDelta({
      files: [{ id: "id0", name: "n0.txt", folder_id: "folder", size_bytes: body.length, mime_type: "text/plain", extension: "txt", region: "auto", updated_at: 300, current_version: 3 }],
      deletedFiles: [], deletedFolders: [], folders: [],
    });
    engine.syncNow(pair.id);
    await engine.runReconcile(pair.id, store);
    expect(raised).toHaveLength(1);
  });
});

describe("two-way catch-up after a gap", () => {
  let directory: string;
  let index: SyncIndex;
  let engine: any;
  let rt: any;
  let triggers: number;
  let scans: number;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "dosya-engine-gap-"));
    await mkdir(join(directory, "files"));
    index = SyncIndex.open(join(directory, "index.db"));
    engine = new SyncEngine("https://example.test", { ...NULL_ENV, userDataDir: join(directory, "appdata") });
    Object.defineProperty(engine, "index", { value: index });
    engine.started = true;
    engine.emitStatus = () => {};
    engine.log = () => {};
    triggers = 0;
    scans = 0;
    engine.runInitialScan = async () => { scans++; };
    const pair = {
      id: "pair", workspaceId: "ws", workspaceName: "S", remoteFolderId: "folder", remoteFolderName: "S",
      localPath: join(directory, "files"), selectiveFolders: [], excludedPatterns: [], region: "auto", pollIntervalMs: 30000,
      syncMode: "two-way", conflictStrategy: "keep-both", enabled: true, createdAt: 1,
    };
    rt = {
      pair, state: EMPTY_PAIR_STATE(pair.id), status: "idle", notices: new Map(), syncing: false,
      localDirty: false, lastFullLocalScanAt: Date.now(), queuedSync: false,
      watcher: { isWatching: () => true, isDegraded: () => false, stop: async () => {}, start: () => {} },
      poller: { isStoreBacked: () => true, remoteStore: () => store, triggerNow: () => { triggers++; }, setAppVisible: () => {}, stop: () => {}, start: () => {} },
    };
    engine.runtimes.set(pair.id, rt);
  });
  afterEach(async () => {
    index.close();
    await rm(directory, { recursive: true, force: true });
  });

  it("recovery and resume plan one full walk through the poller, with no push scan", async () => {
    engine.resumeAfterRecovery("pair", rt);
    expect(scans).toBe(0);
    expect(triggers).toBe(1);
    expect(rt.localDirty).toBe(true);
  });

  it("retrying failed files re-plans the ledger incrementally, without a walk", async () => {
    index.upsertError("pair", { filePath: "a.txt", error: "HTTP 500", retryCount: 9, lastAttemptAt: 1, permanent: true });
    await engine.retryFileErrors("pair");
    expect(rt.localDirty).toBe(false);
    expect(triggers).toBe(1);
    expect(scans).toBe(0);
    expect(index.getError("pair", "a.txt")?.permanent).toBe(false);
  });
});
