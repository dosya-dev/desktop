// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SyncIndex } from "./index-db";
import { reconcile, reconcileRemoteOnly } from "./reconciler";
import { SyncEngine } from "./index";
import { NULL_ENV } from "./env-provider";
import { RemotePoller } from "./remote-poller";
import type { BaseView } from "./planner";
import { EMPTY_PAIR_STATE, type RemoteFileInfo, type SyncPair } from "./types";

describe("reconciliation with persisted sync history", () => {
  let directory: string;
  let root: string;
  let index: SyncIndex;
  let pair: SyncPair;
  let file: RemoteFileInfo;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "dosya-reconcile-index-"));
    root = join(directory, "files");
    await mkdir(root);
    await writeFile(join(root, "notes.txt"), "original version");
    const local = await stat(join(root, "notes.txt"));
    index = SyncIndex.open(join(directory, "index.db"));
    pair = {
      id: "pair", workspaceId: "workspace", workspaceName: "Samples",
      remoteFolderId: "folder", remoteFolderName: "Samples", localPath: root,
      selectiveFolders: [], excludedPatterns: [], region: "auto", pollIntervalMs: 30000,
      syncMode: "two-way", conflictStrategy: "keep-both", enabled: true, createdAt: 1,
    };
    file = {
      id: "file", name: "notes.txt", folder_id: "folder", size_bytes: local.size,
      mime_type: "text/plain", extension: "txt", region: "auto", updated_at: 100,
      current_version: 1,
    };
    index.upsertFile(pair.id, {
      remoteId: file.id, remoteName: file.name, remoteFolderId: file.folder_id,
      remoteSizeBytes: file.size_bytes, remoteUpdatedAt: file.updated_at, remoteVersion: 1,
      localPath: "notes.txt", localSizeBytes: local.size, localMtimeMs: local.mtimeMs,
      syncedAt: 1,
    });
  });

  afterEach(async () => {
    index.close();
    await rm(directory, { recursive: true, force: true });
  });

  function base(): BaseView {
    return {
      fileById: id => index.getFileById(pair.id, id),
      fileByPath: path => index.getFileByPath(pair.id, path),
      files: () => index.iterFiles(pair.id),
      folderByPath: path => index.getFolder(pair.id, path),
      folders: () => index.iterFolders(pair.id),
    };
  }

  const snapshot = (file: RemoteFileInfo) => ({ files: new Map([[file.id, file]]), folders: new Map() });

  it("does not fork an unchanged file whose history is in SQLite", async () => {
    index.close();
    index = SyncIndex.open(join(directory, "index.db"));
    const actions = await reconcile(pair, snapshot(file), base());
    expect(actions).toEqual([]);
  });

  it("updates the tracked cloud file after a local edit instead of inventing a conflict", async () => {
    await writeFile(join(root, "notes.txt"), "a longer local revision");
    const actions = await reconcile(pair, snapshot(file), base());
    expect(actions.map(action => action.type)).toEqual(["upload-update"]);
    expect(actions[0]).toMatchObject({ existingRecord: { remoteId: "file", remoteVersion: 1 } });
  });

  it("still identifies a genuine edit on both sides", async () => {
    await writeFile(join(root, "notes.txt"), "a longer local revision");
    const actions = await reconcile(pair, snapshot({ ...file, current_version: 2, updated_at: 200, size_bytes: 40 }), base());
    expect(actions.map(action => action.type)).toEqual(["conflict"]);
    expect(actions[0]).toMatchObject({ conflict: { remoteId: "file", localSizeBytes: 23, remoteSizeBytes: 40 } });
  });

  it("last-write-wins carries the scanned local state on a download-update over an edit", async () => {
    await writeFile(join(root, "notes.txt"), "a longer local revision");
    const scanned = await stat(join(root, "notes.txt"));
    const lww = { ...pair, conflictStrategy: "last-write-wins" as const };
    const actions = await reconcile(lww, snapshot({ ...file, current_version: 2, updated_at: Date.now() + 3_600_000, size_bytes: 40 }), base());
    expect(actions.map(action => action.type)).toEqual(["download-update"]);
    expect(actions[0]).toMatchObject({ expectedLocal: { sizeBytes: scanned.size, mtimeMs: scanned.mtimeMs } });
  });

  it("the remote-only path leaves expectedLocal unset so the base record is the baseline", async () => {
    const actions = await reconcileRemoteOnly(pair, snapshot({ ...file, current_version: 2, updated_at: 200 }), base());
    expect(actions[0]).toMatchObject({ type: "download-update" });
    expect((actions[0] as { expectedLocal?: unknown }).expectedLocal).toBeUndefined();
  });

  it("does not redownload an unchanged tracked file on the remote-only path", async () => {
    const actions = await reconcileRemoteOnly(pair, snapshot(file), base());
    expect(actions).toEqual([]);
  });

  it("uses the existing version when a remote-only poll finds a cloud edit", async () => {
    const actions = await reconcileRemoteOnly(pair, snapshot({ ...file, current_version: 2, updated_at: 200 }), base());
    expect(actions.map(action => action.type)).toEqual(["download-update"]);
    expect(actions[0]).toMatchObject({ existingRecord: { remoteId: "file", remoteVersion: 1 } });
  });

  it("persists a remote rename so later edits use the new path", async () => {
    const moved = { ...file, name: "renamed.txt" };
    const actions = await reconcile(pair, snapshot(moved), base());
    expect(actions.map(action => action.type)).toEqual(["move-local"]);
    const engine = new SyncEngine("https://example.test", {
      ...NULL_ENV, userDataDir: join(directory, "appdata"),
    }) as any;
    Object.defineProperty(engine, "index", { value: index });
    engine.started = true;
    engine.emitStatus = () => {};
    const rt = {
      pair, state: EMPTY_PAIR_STATE(pair.id), status: "idle", notices: new Map(),
      totalFilesInBatch: 0, completedFilesInBatch: 0,
      totalBytesInBatch: 0, completedBytesInBatch: 0,
    };
    await engine.executeActions(rt, actions);
    expect(index.getFileById(pair.id, file.id)?.localPath).toBe("renamed.txt");
    expect(await reconcile(pair, snapshot(moved), base())).toEqual([]);
    await writeFile(join(root, "renamed.txt"), "a longer local revision");
    expect((await reconcile(pair, snapshot(moved), base())).map(action => action.type)).toEqual(["upload-update"]);
  });

  // S4: the server bumps updated_at on a rename. move-local used to keep the
  // record's old timestamp, so the next cycle read the rename as a content
  // change: a pointless re-download, or with a local edit in between, a false
  // conflict (keep-both) or a silent overwrite (last-write-wins).
  function engineFor(): { engine: any; rt: any } {
    const engine = new SyncEngine("https://example.test", { ...NULL_ENV, userDataDir: join(directory, "appdata") }) as any;
    Object.defineProperty(engine, "index", { value: index });
    engine.started = true;
    engine.emitStatus = () => {};
    const rt = {
      pair, state: EMPTY_PAIR_STATE(pair.id), status: "idle", notices: new Map(),
      totalFilesInBatch: 0, completedFilesInBatch: 0, totalBytesInBatch: 0, completedBytesInBatch: 0,
    };
    return { engine, rt };
  }

  it("a remote rename adopts the server's new timestamp, so nothing is re-downloaded", async () => {
    const moved = { ...file, name: "renamed.txt", updated_at: 150 };
    const { engine, rt } = engineFor();
    await engine.executeActions(rt, await reconcile(pair, snapshot(moved), base()));
    expect(index.getFileById(pair.id, file.id)).toMatchObject({ localPath: "renamed.txt", remoteUpdatedAt: 150 });
    expect(await reconcile(pair, snapshot(moved), base())).toEqual([]);
    expect(await reconcileRemoteOnly(pair, snapshot(moved), base())).toEqual([]);
    // An edit made here afterwards is a plain upload, not a conflict.
    await writeFile(join(root, "renamed.txt"), "a longer local revision");
    expect((await reconcile(pair, snapshot(moved), base())).map((a) => a.type)).toEqual(["upload-update"]);
  });

  it("a rename that also changed the bytes keeps the old version, so the new bytes still download", async () => {
    const moved = { ...file, name: "renamed.txt", updated_at: 150, current_version: 2, size_bytes: 99 };
    const { engine, rt } = engineFor();
    await engine.executeActions(rt, await reconcile(pair, snapshot(moved), base()));
    expect(index.getFileById(pair.id, file.id)).toMatchObject({ localPath: "renamed.txt", remoteVersion: 1, remoteUpdatedAt: 100 });
    expect((await reconcileRemoteOnly(pair, snapshot(moved), base())).map((a) => a.type)).toEqual(["download-update"]);
  });

  // S3: on a case-folding disk the local and remote views were keyed by NFC
  // only while the planner and the index folded case, so a case-only rename
  // here read as "deleted locally" and became delete-remote.
  it.skipIf(process.platform !== "darwin" && process.platform !== "win32")(
    "a case-only local rename becomes a server rename, never a delete",
    async () => {
      const { rename: fsRename } = await import("node:fs/promises");
      await fsRename(join(root, "notes.txt"), join(root, "Notes.txt"));
      const actions = await reconcile(pair, snapshot(file), base());
      expect(actions.map((a) => a.type)).toEqual(["move-remote"]);
      const { engine, rt } = engineFor();
      const renames: string[] = [];
      engine.client.renameFile = async (id: string, name: string) => { renames.push(`${id} ${name}`); };
      engine.client.getFileIntegrity = async () => ({ id: "file", sizeBytes: file.size_bytes, contentHash: null, version: 1, updatedAt: 160 });
      await engine.executeActions(rt, actions);
      expect(renames).toEqual(["file Notes.txt"]);
      expect(index.getFileById(pair.id, file.id)).toMatchObject({ localPath: "Notes.txt", remoteName: "Notes.txt", remoteUpdatedAt: 160 });
      const renamed = { ...file, name: "Notes.txt", updated_at: 160 };
      expect(await reconcile(pair, snapshot(renamed), base())).toEqual([]);
    },
  );

  // S5: delete-local acted on the plan's scan-time view; a save made after
  // the scan was sent to the trash with the server's deletion.
  it("delete-local re-checks the file and keeps one that changed after the plan", async () => {
    const gone = { files: new Map(), folders: new Map() };
    const actions = await reconcile(pair, gone, base());
    expect(actions.map((a) => a.type)).toEqual(["delete-local"]);
    await writeFile(join(root, "notes.txt"), "edited after the scan");
    const { engine, rt } = engineFor();
    const trashed: string[] = [];
    engine.env.trashItem = async (p: string) => { trashed.push(p); };
    await engine.executeActions(rt, actions);
    expect(trashed).toEqual([]);
    expect(await readFile(join(root, "notes.txt"), "utf8")).toBe("edited after the scan");
    expect(index.getFileById(pair.id, file.id)).toBeDefined();
  });

  it("pull mode keeps a locally edited file the server deleted, and never unlinks the rest", async () => {
    await writeFile(join(root, "other.txt"), "untouched");
    const o = await stat(join(root, "other.txt"));
    index.upsertFile(pair.id, {
      remoteId: "other", remoteName: "other.txt", remoteFolderId: "folder", remoteSizeBytes: o.size,
      remoteUpdatedAt: 100, remoteVersion: 1, localPath: "other.txt", localSizeBytes: o.size, localMtimeMs: o.mtimeMs, syncedAt: 1,
    });
    await writeFile(join(root, "notes.txt"), "edited here, deleted there");
    const { engine } = engineFor();
    const pullPair = { ...pair, syncMode: "pull" as const };
    const rt: any = {
      pair: pullPair, state: EMPTY_PAIR_STATE(pair.id), status: "idle", syncing: false, notices: new Map(),
      totalFilesInBatch: 0, completedFilesInBatch: 0, totalBytesInBatch: 0, completedBytesInBatch: 0,
    };
    engine.runtimes.set(pair.id, rt);
    // NULL_ENV's trash refuses, so the unchanged file must land in the sync
    // root's own trash folder rather than being unlinked.
    await engine.handleRemoteChanges(pair.id, { files: new Map(), folders: new Map() });
    expect(await readFile(join(root, "notes.txt"), "utf8")).toBe("edited here, deleted there");
    expect(index.getFileById(pair.id, "file")).toBeUndefined(); // forgotten, not deleted
    await expect(stat(join(root, "other.txt"))).rejects.toThrow();
    expect(await readFile(join(root, ".dosya-trash", "other.txt"), "utf8")).toBe("untouched");
    expect(index.getFileById(pair.id, "other")).toBeUndefined();
    // The trash folder is invisible to the next scan.
    const again = await reconcile(pair, { files: new Map([[file.id, file]]), folders: new Map() }, base());
    expect(again.some((a) => JSON.stringify(a).includes(".dosya-trash"))).toBe(false);
  });

  // S7: a snapshot that arrived while a pull run was in flight was dropped,
  // and an idle poller never sends the same state twice.
  it("pull mode applies a snapshot that arrived mid-run, and asks for redelivery after a failed run", async () => {
    const { engine } = engineFor();
    const redeliver = vi.fn();
    const rt: any = {
      pair: { ...pair, syncMode: "pull" }, state: EMPTY_PAIR_STATE(pair.id), status: "idle", syncing: false,
      notices: new Map(), poller: { redeliverNext: redeliver, triggerNow: vi.fn() },
      totalFilesInBatch: 0, completedFilesInBatch: 0, totalBytesInBatch: 0, completedBytesInBatch: 0,
    };
    engine.runtimes.set(pair.id, rt);
    const downloaded: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    engine.downloadRemoteFile = async (_rt: any, f: RemoteFileInfo) => { downloaded.push(f.id); if (f.id === "n1") await gate; };
    const withNew = (id: string) => ({
      files: new Map([[file.id, file], [id, { ...file, id, name: `${id}.txt` }]]), folders: new Map(),
    });
    const first = engine.handleRemoteChanges(pair.id, withNew("n1"));
    await new Promise((r) => setTimeout(r, 10));
    await engine.handleRemoteChanges(pair.id, withNew("n2")); // arrives mid-run
    release();
    await first;
    await new Promise((r) => setTimeout(r, 50));
    expect(downloaded).toEqual(["n1", "n2"]);

    engine.ensureDiskSpace = async () => { throw new Error("Low disk space"); };
    await engine.handleRemoteChanges(pair.id, withNew("n3"));
    expect(redeliver).toHaveBeenCalledTimes(1);
  });

  // H6: the pull modes read the SQLite store. The pass downloads what is out
  // of step and nothing else, and leaves no change rows behind.
  it("pull mode over the SQLite store downloads only out-of-step files and consumes the change set", async () => {
    const { SqliteRemoteStore } = await import("./remote-store");
    const { engine } = engineFor();
    const rt: any = {
      pair: { ...pair, syncMode: "pull" }, state: EMPTY_PAIR_STATE(pair.id), status: "idle", syncing: false,
      notices: new Map(), poller: { redeliverNext: vi.fn(), triggerNow: vi.fn() },
      totalFilesInBatch: 0, completedFilesInBatch: 0, totalBytesInBatch: 0, completedBytesInBatch: 0,
    };
    engine.runtimes.set(pair.id, rt);
    const downloaded: string[] = [];
    engine.downloadRemoteFile = async (_rt: any, f: RemoteFileInfo) => { downloaded.push(f.id); };
    const store = new SqliteRemoteStore(index, pair.id, pair.remoteFolderId);
    store.beginFull();
    store.fullFolders([]);
    store.fullFilesPage([file, { ...file, id: "n1", name: "n1.txt" }]);
    store.endFull();
    store.applyDelta({ files: [{ ...file, id: "n2", name: "n2.txt" }], deletedFiles: [], deletedFolders: [], folders: [] });
    expect(store.changeCount()).toBeGreaterThan(0);
    await engine.handleRemoteChanges(pair.id, store);
    expect(downloaded).toEqual(["n1", "n2"]);
    expect(store.changeCount()).toBe(0);
    expect(store.allDirty()).toBe(false);
  });

  // Final review 2026-11-28: the change-set pass. A pass that consumed the
  // change set and then failed part way must leave the next pass a full
  // selection, and a file a change-set pass skipped without failing must be
  // caught by the periodic full selection (every 20 passes).
  describe("pull change-set passes", () => {
    async function pullEngine(onDownload: (f: RemoteFileInfo) => void | Promise<void>) {
      const { SqliteRemoteStore } = await import("./remote-store");
      const { engine } = engineFor();
      const rt: any = {
        pair: { ...pair, syncMode: "pull" }, state: EMPTY_PAIR_STATE(pair.id), status: "idle", syncing: false,
        notices: new Map(), poller: { redeliverNext: vi.fn(), triggerNow: vi.fn() },
        totalFilesInBatch: 0, completedFilesInBatch: 0, totalBytesInBatch: 0, completedBytesInBatch: 0,
      };
      engine.runtimes.set(pair.id, rt);
      engine.ensureDiskSpace = async () => {};
      // A real download writes the base row; this one does too, so a landed
      // file is in step and a skipped or failed one is not.
      engine.downloadRemoteFile = async (_rt: any, f: RemoteFileInfo) => {
        await onDownload(f);
        index.upsertFile(pair.id, {
          remoteId: f.id, remoteName: f.name, remoteFolderId: f.folder_id, remoteSizeBytes: f.size_bytes,
          remoteUpdatedAt: f.updated_at, remoteVersion: f.current_version, localPath: f.name,
          localSizeBytes: f.size_bytes, localMtimeMs: 1, onDisk: true, syncedAt: 1,
        });
      };
      const store = new SqliteRemoteStore(index, pair.id, pair.remoteFolderId);
      store.beginFull();
      store.fullFolders([]);
      store.fullFilesPage([file]);
      store.endFull();
      const pass = () => engine.handleRemoteChanges(pair.id, store);
      await pass(); // the first pass is a full selection; nothing out of step
      return { engine, rt, store, pass };
    }
    const add = (store: any, ...ids: string[]) =>
      store.applyDelta({ files: ids.map((id) => ({ ...file, id, name: `${id}.txt` })), deletedFiles: [], deletedFolders: [], folders: [] });

    it("a change-set pass that fails part way leaves the next pass a full selection", async () => {
      const seen: string[] = [];
      let failOn: string | null = null;
      const { rt, store, pass } = await pullEngine((f) => {
        seen.push(f.id);
        if (f.id === failOn) throw new Error("socket hang up");
      });
      add(store, "n1");
      await pass();
      expect(rt.pullPlan).toMatchObject({ deltaPasses: 1, needsFull: false });
      // Two changes; the first download fails and ends the pass.
      add(store, "a2", "b2");
      seen.length = 0;
      failOn = "a2";
      await pass();
      expect(seen).toEqual(["a2"]);
      expect(store.changeCount()).toBe(0); // consumed, so only a full selection can find b2
      expect(rt.pullPlan.needsFull).toBe(true);
      failOn = null;
      seen.length = 0;
      await pass(); // no new changes at all
      expect(seen.sort()).toEqual(["a2", "b2"]);
      expect(rt.pullPlan).toMatchObject({ deltaPasses: 0, needsFull: false });
      expect(index.getFileById(pair.id, "b2")).toBeDefined();
    });

    it("a file a change-set pass skipped is picked up by the periodic full selection", async () => {
      const { LocalChangedDuringDownloadError } = await import("./download-guard");
      const seen: string[] = [];
      let skip = true;
      const { engine, rt, store, pass } = await pullEngine((f) => {
        seen.push(f.id);
        // Skipped without failing the pass: a save landed during the
        // download, so it becomes a conflict and no base row is written.
        if (f.id === "s1" && skip) { skip = false; throw new LocalChangedDuringDownloadError("s1.txt"); }
      });
      engine.raiseConflict = async () => {};
      add(store, "s1");
      seen.length = 0;
      await pass();
      expect(seen).toEqual(["s1"]);
      expect(rt.pullPlan).toMatchObject({ deltaPasses: 1, needsFull: false });
      expect(store.changeCount()).toBe(0);
      expect(index.getFileById(pair.id, "s1")).toBeUndefined();
      // Further passes with an unrelated change each: change-set passes,
      // which never look at s1 again, until the periodic full selection.
      let passes = 1;
      while (index.getFileById(pair.id, "s1") === undefined && passes < 40) {
        add(store, `u${passes}`);
        await pass();
        passes++;
      }
      expect(index.getFileById(pair.id, "s1")).toBeDefined();
      // Pass 1 skipped it; passes 2..20 are change-set passes; the 21st is
      // the full selection (deltaPasses reached PULL_FULL_SELECTION_EVERY).
      expect(passes).toBe(21);
      expect(rt.pullPlan).toMatchObject({ deltaPasses: 0, needsFull: false });
    });
  });

  // 10: a pair saved without a conflict strategy was last-write-wins in the
  // reconciler and the push planner but keep-both everywhere else.
  it("a pair with no stored strategy reconciles as keep-both", async () => {
    await writeFile(join(root, "notes.txt"), "a longer local revision");
    const legacy = { ...pair, conflictStrategy: undefined as any };
    const actions = await reconcile(legacy, snapshot({ ...file, current_version: 2, updated_at: Date.now() + 3_600_000, size_bytes: 40 }), base());
    expect(actions.map((a) => a.type)).toEqual(["conflict"]);
  });

  // 11: a step-5 failure was a console line only.
  it("a failed move, delete or conflict action is ledgered for the Sync page", async () => {
    const { engine, rt } = engineFor();
    engine.raiseConflict = async () => { throw new Error("disk said no"); };
    await engine.executeActions(rt, [{
      type: "conflict",
      conflict: { id: "c1", pairId: pair.id, localPath: join(root, "notes.txt"), remoteName: "notes.txt", remoteId: "file",
        localMtimeMs: 1, remoteUpdatedAt: 1, localSizeBytes: 1, remoteSizeBytes: 1, detectedAt: 1 },
    }]);
    expect(index.getError(pair.id, "notes.txt")?.error).toMatch(/disk said no/);
  });

  // P8: crashed-download temps are removed by the scan walk itself (there
  // used to be a second full walk at every pair start), stale ones only.
  it("the scan removes a stale download temp and leaves a fresh one", async () => {
    const { utimes } = await import("node:fs/promises");
    await writeFile(join(root, "old.bin.dosya-sync-tmp"), "partial");
    await writeFile(join(root, "old.bin.dosya-sync-tmp.meta"), "{}");
    const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
    await utimes(join(root, "old.bin.dosya-sync-tmp"), hourAgo, hourAgo);
    await utimes(join(root, "old.bin.dosya-sync-tmp.meta"), hourAgo, hourAgo);
    await writeFile(join(root, "new.bin.dosya-sync-tmp"), "in flight");
    const actions = await reconcile(pair, snapshot(file), base());
    expect(actions).toEqual([]);
    await expect(stat(join(root, "old.bin.dosya-sync-tmp"))).rejects.toThrow();
    await expect(stat(join(root, "old.bin.dosya-sync-tmp.meta"))).rejects.toThrow();
    expect((await stat(join(root, "new.bin.dosya-sync-tmp"))).isFile()).toBe(true);
  });

  // P6: two-way uploads ran one at a time and remote folders were created
  // one by one. Folders must still be parent-before-child.
  it("runs two-way uploads in a bounded pool and creates remote folders level by level", async () => {
    const { engine, rt } = engineFor();
    engine.config = { maxConcurrentTransfers: 3 };
    let inFlight = 0;
    let peak = 0;
    engine.uploadLocalFile = async () => {
      inFlight++; peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight--;
    };
    // Eight new small files would take the manifest route (F16); here that
    // route hands every file back, as it does when the manifest request
    // fails, so the pool below is what is measured.
    engine.uploadSmallFiles = async (_rt: any, small: any[], large: any[]) => { large.push(...small); };
    const created: string[] = [];
    let level = 0;
    engine.ensureRemoteFolder = async (_rt: any, relPath: string) => {
      // A child must never start before every folder of the level above has finished.
      const depth = relPath.split("/").length;
      expect(depth).toBeGreaterThanOrEqual(level);
      level = depth;
      await new Promise((r) => setTimeout(r, 5));
      created.push(relPath);
      index.upsertFolder(pair.id, { remoteId: relPath, remoteName: relPath, remoteParentId: null, localPath: relPath, syncedAt: 1 });
      return relPath;
    };
    const folder = (rel: string) => ({ type: "create-remote-folder", localPath: join(root, rel), parentRemoteId: null, name: rel.split("/").pop() });
    const upload = (i: number) => ({ type: "upload-new", localPath: join(root, `u${i}.txt`), remoteFolderId: null, stat: { sizeBytes: 1, mtimeMs: 1, isDirectory: false }, fileName: `u${i}.txt` });
    await engine.executeActions(rt, [
      folder("a/b/c"), folder("a"), folder("x"), folder("a/b"), folder("x/y"),
      ...Array.from({ length: 8 }, (_, i) => upload(i)),
    ]);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(3);
    expect(created.indexOf("a")).toBeLessThan(created.indexOf("a/b"));
    expect(created.indexOf("a/b")).toBeLessThan(created.indexOf("a/b/c"));
    expect(created.indexOf("x")).toBeLessThan(created.indexOf("x/y"));
    expect(created).toHaveLength(5);
  });

  // Bounty 2026-11-07: excludes filtered only the local scan, so a remote
  // `.git/hooks/pre-commit` was created inside the excluded local `.git`.
  describe("remote paths under an excluded folder", () => {
    const gitTree = (gitName: string) => ({
      folders: new Map([
        ["g", { id: "g", name: gitName, parent_id: "folder", file_count: 0 }],
        ["h", { id: "h", name: "hooks", parent_id: "g", file_count: 1 }],
      ]),
      files: new Map([[file.id, file], ["hook", { ...file, id: "hook", name: "pre-commit", folder_id: "h", size_bytes: 20 }]]),
    });
    const touchesGit = (actions: { type: string }[]) =>
      actions.filter((a: any) =>
        (a.type === "create-local-folder" && /\.git/i.test(a.name)) ||
        (a.type === "download-new" && a.remoteFile?.id === "hook"));

    it("plans nothing for them on the full pass", async () => {
      const excluded = { ...pair, excludedPatterns: [".git"] };
      expect(touchesGit(await reconcile(excluded, gitTree(".git"), base()))).toEqual([]);
    });

    it("plans nothing for them on the remote-only pass", async () => {
      const excluded = { ...pair, excludedPatterns: [".git"] };
      expect(touchesGit(await reconcileRemoteOnly(excluded, gitTree(".git"), base()))).toEqual([]);
    });

    it.skipIf(process.platform !== "darwin" && process.platform !== "win32")(
      "treats a case variant as the excluded folder where the filesystem folds case", async () => {
        const excluded = { ...pair, excludedPatterns: [".git"] };
        expect(touchesGit(await reconcile(excluded, gitTree(".GIT"), base()))).toEqual([]);
        expect(touchesGit(await reconcileRemoteOnly(excluded, gitTree(".GIT"), base()))).toEqual([]);
      });

    it("refuses .git even when nothing excludes it", async () => {
      expect(touchesGit(await reconcile(pair, gitTree(".git"), base()))).toEqual([]);
    });

    it("still syncs the same tree under an ordinary name", async () => {
      expect(touchesGit(await reconcile(pair, gitTree("tools"), base())).length).toBeGreaterThan(0);
    });
  });

  // Bounty 2026-11-07: a remote rename onto the name of an untracked local
  // file renamed over it, even with keep-both.
  it("a remote rename never replaces an unrelated local file", async () => {
    const engine = new SyncEngine("https://example.test", {
      ...NULL_ENV, userDataDir: join(directory, "appdata"),
    }) as any;
    Object.defineProperty(engine, "index", { value: index });
    engine.started = true;
    engine.emitStatus = () => {};
    engine.log = () => {};
    const rt = {
      pair, state: EMPTY_PAIR_STATE(pair.id), status: "idle", notices: new Map(),
      totalFilesInBatch: 0, completedFilesInBatch: 0,
      totalBytesInBatch: 0, completedBytesInBatch: 0,
    };
    const moved = { ...file, name: "private.txt", updated_at: 200 };
    // Planned before the local file appears (the paused/offline case), so the
    // executor is the last line.
    const actions = await reconcileRemoteOnly(pair, snapshot(moved), base());
    expect(actions.map((a) => a.type)).toEqual(["move-local"]);
    await writeFile(join(root, "private.txt"), "LOCAL-PRIVATE-BYTES");
    await engine.executeActions(rt, actions);
    expect(await readFile(join(root, "private.txt"), "utf8")).toBe("LOCAL-PRIVATE-BYTES");
    expect(await readFile(join(root, "notes.txt"), "utf8")).toBe("original version");
    expect(index.getFileById(pair.id, file.id)?.localPath).toBe("notes.txt");
  });

  it("leaves case-colliding remote files out of the plan and reports them", async () => {
    const upper: RemoteFileInfo = { ...file, id: "upper", name: "Notes.txt", size_bytes: 5 };
    const lower: RemoteFileInfo = { ...file, id: "lower", name: "notes.txt", size_bytes: 7 };
    const reported: { remoteId: string; relPath: string }[][] = [];
    // A base row at the collided key whose remote id is absent from the
    // snapshot: the stale sweep would drop it if it did not skip collided keys.
    index.upsertFile(pair.id, {
      remoteId: "gone", remoteName: "Notes.txt", remoteFolderId: "folder",
      remoteSizeBytes: 5, remoteUpdatedAt: 1, remoteVersion: 1,
      localPath: "Notes.txt", localSizeBytes: 5, localMtimeMs: 1, syncedAt: 1,
    });
    const stale: string[] = [];
    const actions = await reconcile(
      pair, { files: new Map([[upper.id, upper], [lower.id, lower]]), folders: new Map() }, base(),
      undefined, undefined, undefined, undefined, (ids) => stale.push(...ids),
      (groups) => reported.push(...groups),
    );
    const folds = process.platform === "darwin" || process.platform === "win32";
    if (folds) {
      expect(stale).not.toContain("gone");
      expect(stale).not.toContain("upper");
      expect(stale).not.toContain("lower");
      expect(actions.filter((a) => a.type !== "create-local-folder")).toEqual([]);
      expect(reported.map((g) => g.map((m) => m.remoteId).sort())).toEqual([["lower", "upper"]]);
    } else {
      expect(reported).toEqual([]);
    }
  });

  it("reconcileRemoteOnly does not download a new case twin over a synced file", async () => {
    const twin: RemoteFileInfo = { ...file, id: "twin", name: "Notes.txt", size_bytes: 9 };
    const reported: { remoteId: string; relPath: string }[][] = [];
    const actions = await reconcileRemoteOnly(
      pair, { files: new Map([[file.id, file], [twin.id, twin]]), folders: new Map() }, base(),
      undefined, undefined, (groups) => reported.push(...groups),
    );
    const downloads = actions.filter((a) => a.type === "download-new");
    if (process.platform === "darwin" || process.platform === "win32") {
      expect(downloads).toEqual([]);
      expect(reported.map((g) => g.map((m) => m.remoteId).sort())).toEqual([["file", "twin"]]);
    } else {
      expect(downloads).toHaveLength(1);
      expect(reported).toEqual([]);
    }
  });

  it.skipIf(process.platform !== "darwin" && process.platform !== "win32")(
    "a renamed twin is no longer blocked by the previous cycle's collision rows", async () => {
      const upper: RemoteFileInfo = { ...file, id: "upper", name: "Report.txt", size_bytes: 5 };
      const lower: RemoteFileInfo = { ...file, id: "lower", name: "report.txt", size_bytes: 7 };
      const engine = new SyncEngine("https://example.test", { ...NULL_ENV, userDataDir: join(directory, "appdata") }) as any;
      Object.defineProperty(engine, "index", { value: index });
      engine.started = true;
      engine.emitStatus = () => {};
      engine.log = () => {};
      engine.flushSyncFlags = async () => {};
      const planned: string[][] = [];
      engine.executeActions = async (_rt: unknown, actions: { type: string }[]) => { planned.push(actions.map((a) => a.type)); };
      const rt = {
        pair, state: EMPTY_PAIR_STATE(pair.id), status: "idle", notices: new Map(), syncing: false,
        localDirty: true, lastFullLocalScanAt: 0,
        poller: new RemotePoller({ fetchSnapshotFast: async () => ({ files: [], folders: [], deleted: { files: [], folders: [] } }) } as any, pair),
      };
      engine.runtimes.set(pair.id, rt);
      await engine.runReconcile(pair.id, { files: new Map([[upper.id, upper], [lower.id, lower]]), folders: new Map() });
      expect(index.getError(pair.id, "Report.txt")?.permanent).toBe(true);
      expect(index.getError(pair.id, "report.txt")?.permanent).toBe(true);
      // The user renamed "Report.txt" on the web: only the survivor remains.
      rt.localDirty = true;
      await engine.runReconcile(pair.id, { files: new Map([[lower.id, lower]]), folders: new Map() });
      expect(index.getError(pair.id, "report.txt")).toBeUndefined();
      expect(index.getError(pair.id, "Report.txt")).toBeUndefined();
      expect(planned[1]).toContain("download-new");
    });

  it("prunes confirmed records absent on both sides before their path is reused", async () => {
    await rm(join(root, "notes.txt"));
    const empty = { files: new Map(), folders: new Map() };
    expect(await reconcile(pair, empty, base(), undefined, undefined, undefined, undefined,
      ids => ids.forEach(id => index.deleteFileById(pair.id, id)))).toEqual([]);
    expect(index.getFileById(pair.id, file.id)).toBeUndefined();
    await writeFile(join(root, "notes.txt"), "original version");
    expect((await reconcile(pair, snapshot({ ...file, id: "replacement" }), base())).map(action => action.type)).toEqual(["conflict"]);
  });

  it("does not let an obsolete remote id delete a path now occupied by a new remote id", async () => {
    const actions = await reconcile(pair, snapshot({ ...file, id: "replacement" }), base());
    expect(actions.map(action => action.type)).toEqual(["conflict"]);
  });

  it("preserves both versions when a remote-only poll sees a replacement id at a tracked path", async () => {
    const actions = await reconcileRemoteOnly(pair, snapshot({ ...file, id: "replacement" }), base());
    expect(actions.map(action => action.type)).toEqual(["conflict"]);
  });

  it("ignores an obsolete id even after the replacement has its own confirmed SQLite row", async () => {
    index.upsertFile(pair.id, { ...index.getFileById(pair.id, file.id)!, remoteId: "replacement", syncedAt: 2 });
    expect(base().fileByPath("notes.txt")?.remoteId).toBe("replacement");
    const actions = await reconcileRemoteOnly(pair, snapshot({ ...file, id: "replacement" }), base());
    expect(actions).toEqual([]);
  });

  it.each(["full", "remote-only"])("retains the mass-deletion safeguard with SQLite history on the %s path", async mode => {
    const original = index.getFileById(pair.id, file.id)!;
    for (let i = 1; i < 24; i++) {
      const localPath = `notes-${i}.txt`;
      await writeFile(join(root, localPath), "original version");
      const local = await stat(join(root, localPath));
      index.upsertFile(pair.id, {
        ...original, remoteId: `file-${i}`, remoteName: localPath, localPath,
        localMtimeMs: local.mtimeMs,
      });
    }
    const withheld: Array<{ count: number; reason: string }> = [];
    const report = (count: number, reason: string) => withheld.push({ count, reason });
    const empty = { files: new Map(), folders: new Map() };
    const actions = mode === "full"
      ? await reconcile(pair, empty, base(), undefined, undefined, undefined, report)
      : await reconcileRemoteOnly(pair, empty, base(), undefined, report);
    expect(actions.filter(action => action.type === "delete-local" || action.type === "delete-remote")).toEqual([]);
    expect(withheld).toEqual([{ count: 24, reason: "over-threshold" }]);
    expect(index.countFiles(pair.id)).toBe(24);
  });

  it("Retry transfers an untracked failed local file even when the watcher reports no new changes", async () => {
    await writeFile(join(root, "retry.txt"), "recovered sample");
    index.upsertError(pair.id, { filePath: "retry.txt", error: "EACCES", retryCount: 1, lastAttemptAt: 1, permanent: false });
    const engine = new SyncEngine("https://example.test", { ...NULL_ENV, userDataDir: join(directory, "appdata") }) as any;
    Object.defineProperty(engine, "index", { value: index });
    engine.started = true;
    engine.emitStatus = () => {};
    engine.log = () => {};
    engine.flushSyncFlags = async () => {};
    let scheduled: Promise<void> | undefined;
    const poller = new RemotePoller({
      fetchSnapshotFast: async () => ({ files: [file], folders: [], deleted: { files: [], folders: [] } }),
    } as any, pair);
    // Warm the real poller's snapshot cache before the local retry request.
    await (poller as any).poll();
    poller.on("snapshot", remote => { scheduled = engine.runReconcile(pair.id, remote); });
    const rt = {
      pair, state: EMPTY_PAIR_STATE(pair.id), status: "idle", notices: new Map(), syncing: false,
      localDirty: false, lastFullLocalScanAt: Date.now(),
      poller,
    };
    engine.runtimes.set(pair.id, rt);
    const transfer = vi.fn(async () => { index.clearError(pair.id, "retry.txt"); });
    engine.uploadLocalFile = transfer;
    await engine.retryFileErrors(pair.id);
    await vi.waitFor(() => expect(scheduled).toBeDefined());
    await scheduled;
    expect(transfer).toHaveBeenCalledWith(rt, join(root, "retry.txt"), "retry.txt");
    expect(index.getError(pair.id, "retry.txt")).toBeUndefined();
  });

  it("skips unchanged idle polls but emits unchanged snapshots for explicit local requests", async () => {
    const poller = new RemotePoller({
      fetchSnapshotFast: async () => ({ files: [file], folders: [], deleted: { files: [], folders: [] } }),
    } as any, pair);
    const snapshots = vi.fn();
    poller.on("snapshot", snapshots);
    await (poller as any).poll();
    await (poller as any).poll();
    expect(snapshots).toHaveBeenCalledTimes(1);
    poller.triggerNow();
    await vi.waitFor(() => expect(snapshots).toHaveBeenCalledTimes(2));
    await (poller as any).poll();
    expect(snapshots).toHaveBeenCalledTimes(2);
  });

  it("retains a Retry requested while another transfer is still running", async () => {
    await writeFile(join(root, "active.txt"), "active sample");
    const engine = new SyncEngine("https://example.test", { ...NULL_ENV, userDataDir: join(directory, "appdata") }) as any;
    Object.defineProperty(engine, "index", { value: index });
    engine.started = true;
    engine.emitStatus = () => {};
    engine.log = () => {};
    engine.flushSyncFlags = async () => {};
    const poller = new RemotePoller({
      fetchSnapshotFast: async () => ({ files: [file], folders: [], deleted: { files: [], folders: [] } }),
    } as any, pair);
    await (poller as any).poll();
    poller.on("snapshot", remote => { void engine.runReconcile(pair.id, remote); });
    const rt = {
      pair, state: EMPTY_PAIR_STATE(pair.id), status: "idle", notices: new Map(), syncing: false,
      localDirty: true, lastFullLocalScanAt: Date.now(), poller, queuedSync: false,
    };
    engine.runtimes.set(pair.id, rt);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const transfer = vi.fn(async (_rt, _absPath, relPath) => {
      if (relPath === "active.txt") await held;
      if (relPath === "retry.txt") index.clearError(pair.id, relPath);
    });
    engine.uploadLocalFile = transfer;
    const active = engine.runReconcile(pair.id, snapshot(file));
    await vi.waitFor(() => expect(transfer).toHaveBeenCalledWith(rt, join(root, "active.txt"), "active.txt"));
    // This file was not in the already planned transfer batch.
    await writeFile(join(root, "retry.txt"), "recovered sample");
    index.upsertError(pair.id, { filePath: "retry.txt", error: "EACCES", retryCount: 1, lastAttemptAt: 1, permanent: false });
    await engine.retryFileErrors(pair.id);
    await vi.waitFor(() => expect((poller as any).snapshotRequested).toBe(false));
    release();
    await active;
    await vi.waitFor(() => expect(transfer).toHaveBeenCalledWith(rt, join(root, "retry.txt"), "retry.txt"));
    expect(index.getError(pair.id, "retry.txt")).toBeUndefined();
    await vi.waitFor(() => expect(rt.syncing).toBe(false));
  });
});
