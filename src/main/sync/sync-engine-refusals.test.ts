// @vitest-environment node
//
// Runs on vitest (see vitest.config.ts) for the same reason the maintenance
// test does: index.ts uses bundler-style resolution Node's runner can't load.
//
// What the server REFUSES must not be recorded as done. Three paths used to
// do exactly that when a member without the delete/move permission synced:
//
//  - delete-remote swallowed the 403 and dropped the index row anyway, so the
//    still-present cloud file read as new on the next cycle and was
//    re-uploaded: a delete that quietly undid itself;
//  - deleteFilesBatch only checked 401, so a 403 was "success" to the folder
//    removal and mass-deletion paths and every row was dropped;
//  - a refused move fell back to delete + re-upload, creating a duplicate.
//
// These construct a real SyncEngine over a real (temporary) sync index, the
// way sync-engine-maintenance.test.ts does, and swap the RemoteClient methods
// for ones that answer with the server's 403.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SyncEngine } from "./index";
import { RemoteRefusedError } from "./remote-client";
import { VersionTargetGoneError } from "./upload-metadata";
import { closeSyncIndex } from "./config";
import { NULL_ENV } from "./env-provider";
import { EMPTY_PAIR_STATE, type SyncAction, type SyncFileRecord, type SyncPair } from "./types";
import type { SyncIndex } from "./index-db";

function fakePair(id: string): SyncPair {
  return {
    id,
    workspaceId: "ws1",
    workspaceName: "Workspace",
    remoteFolderId: null,
    remoteFolderName: "Folder",
    // A real, empty folder: server deletes re-check the root and the path first.
    localPath: dataDir,
    selectiveFolders: [],
    excludedPatterns: [],
    region: "auto",
    pollIntervalMs: 60_000,
    syncMode: "two-way",
    conflictStrategy: "last-write-wins",
    enabled: true,
    createdAt: Date.now(),
  };
}

/** Minimal PairRuntime - same shape addPair builds, private to index.ts. */
function fakeRuntime(pair: SyncPair) {
  return {
    pair,
    state: EMPTY_PAIR_STATE(pair.id),
    watcher: null,
    poller: null,
    status: "idle" as string,
    errorMessage: null as string | null,
    syncing: false,
    queuedSync: false,
    queuedEvents: new Map(),
    queuedOverflow: false,
    rateLimitResumeTimer: null,
    rescanTimer: null,
    notices: new Map(),
    pendingDeletion: null as null | {
      count: number; sample: { remoteId: string; localPath: string }[]; heldAt: number;
    },
    totalFilesInBatch: 0,
    completedFilesInBatch: 0,
    totalBytesInBatch: 0,
    completedBytesInBatch: 0,
    batchStartedAt: 0,
    phase: null,
    scannedFiles: 0,
    scannedFolders: 0,
    statusText: "",
    localDirty: true,
    lastFullLocalScanAt: 0,
    syncStartedAt: 0,
    lastProgressAt: 0,
    lastProgressLogAt: 0,
  };
}

function record(remoteId: string, localPath: string): SyncFileRecord {
  return {
    remoteId, remoteName: localPath.split("/").pop()!, remoteFolderId: null,
    remoteSizeBytes: 10, remoteUpdatedAt: 1, remoteVersion: 1,
    localPath, localSizeBytes: 10, localMtimeMs: 1000, syncedAt: 1000,
  };
}

type Rt = ReturnType<typeof fakeRuntime>;
type EngineInternals = {
  runtimes: Map<string, Rt>;
  index: SyncIndex;
  client: {
    deleteFile: (id: string) => Promise<void>;
    deleteFilesBatch: (ws: string, ids: string[]) => Promise<{ deleted: number; deletedIds: string[] }>;
    moveFile: (id: string, folderId: string | null) => Promise<void>;
    renameFile: (id: string, name: string) => Promise<void>;
    uploadFile: (...args: any[]) => Promise<any>;
  };
  tryDeltaUpload: (...args: any[]) => Promise<any>;
  uploadLocalFile: (rt: Rt, absPath: string, relPath: string) => Promise<void>;
  executeActions: (rt: Rt, actions: SyncAction[]) => Promise<void>;
  executeQueuedOps: (rt: Rt, batch: unknown[]) => Promise<void>;
  resumeAfterDecision: (rt: Rt) => void;
  logs: { message: string }[];
  started: boolean;
};

/** Hold exactly these files (and folders), the way the watcher's valve does. */
function holdExact(engine: EngineInternals, rt: Rt, files: { remoteId: string; localPath: string }[], folders: string[] = []) {
  engine.index.replaceHeldDeletions(rt.pair.id, files, folders);
  const held = { count: files.length, sample: files.slice(0, 5), heldAt: 1 };
  rt.pendingDeletion = held;
  rt.status = "needs-confirmation";
  return held;
}

/** A held deletion of a.txt and b.txt (both tracked, both absent on disk). */
const heldAB = (engine: EngineInternals, rt: Rt) =>
  holdExact(engine, rt, [{ remoteId: "f1", localPath: "a.txt" }, { remoteId: "f2", localPath: "b.txt" }]);

const refused = (message: string) => new RemoteRefusedError(message, 403);

let dataDir: string;

function withEngine() {
  const engine = new SyncEngine("https://api.dosya.dev", { ...NULL_ENV, userDataDir: dataDir }) as unknown as EngineInternals & SyncEngine;
  engine.started = true;
  const pair = fakePair("pair1");
  const rt = fakeRuntime(pair);
  engine.runtimes.set(pair.id, rt);
  return { engine, pair, rt };
}

describe("SyncEngine keeps refused remote deletes and moves visible", () => {
  beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), "dosya-sync-refusals-")); });
  afterEach(() => { closeSyncIndex(); rmSync(dataDir, { recursive: true, force: true }); });

  it("a 403 on delete-remote keeps the index row and records a permanent file error", async () => {
    const { engine, pair, rt } = withEngine();
    const rec = record("f1", "docs/report.pdf");
    engine.index.upsertFile(pair.id, rec);
    let calls = 0;
    engine.client.deleteFile = async () => { calls++; throw refused("You don't have permission to delete this file"); };

    await engine.executeActions(rt, [{ type: "delete-remote", remoteId: "f1", record: rec }]);

    expect(engine.index.getFileById(pair.id, "f1")).toBeDefined();
    const err = engine.index.getError(pair.id, "docs/report.pdf");
    expect(err?.permanent).toBe(true);
    expect(err?.error).toMatch(/You don't have permission to delete this file/);
    expect(engine.logs.some((l) => /docs\/report\.pdf/.test(l.message) && /permission/.test(l.message))).toBe(true);

    // The refusal is permanent: the next cycle does not ask the server again.
    await engine.executeActions(rt, [{ type: "delete-remote", remoteId: "f1", record: rec }]);
    expect(calls).toBe(1);
  });

  it("a successful delete-remote still drops the row", async () => {
    const { engine, pair, rt } = withEngine();
    const rec = record("f1", "a.txt");
    engine.index.upsertFile(pair.id, rec);
    engine.client.deleteFile = async () => {};

    await engine.executeActions(rt, [{ type: "delete-remote", remoteId: "f1", record: rec }]);

    expect(engine.index.getFileById(pair.id, "f1")).toBeUndefined();
  });

  it("a 403 on the mass-deletion confirm restores the hold and never claims files were deleted", async () => {
    const { engine, pair, rt } = withEngine();
    engine.index.upsertFile(pair.id, record("f1", "a.txt"));
    engine.index.upsertFile(pair.id, record("f2", "b.txt"));
    const held = heldAB(engine, rt);
    engine.client.deleteFilesBatch = async () => { throw refused("No delete permission"); };
    engine.resumeAfterDecision = () => { throw new Error("must not resume after a refusal"); };

    await expect(engine.confirmPendingDeletion(pair.id)).rejects.toThrow("No delete permission");

    expect(rt.pendingDeletion).toBe(held);
    expect(rt.status).toBe("needs-confirmation");
    expect(engine.index.getFileById(pair.id, "f1")).toBeDefined();
    expect(engine.index.getFileById(pair.id, "f2")).toBeDefined();
    expect(engine.logs.some((l) => /^Deleted \d/.test(l.message))).toBe(false);
    expect(engine.logs.some((l) => /No delete permission/.test(l.message))).toBe(true);
  });

  it("a 2xx shortfall on confirm drops only the ids the server listed and ledgers the rest", async () => {
    const { engine, pair, rt } = withEngine();
    engine.index.upsertFile(pair.id, record("f1", "a.txt"));
    engine.index.upsertFile(pair.id, record("f2", "b.txt"));
    heldAB(engine, rt);
    // Two requested; the server trashed one (the other was someone else's
    // under delete_own_files, or already gone) and says which.
    engine.client.deleteFilesBatch = async () => ({ deleted: 1, deletedIds: ["f1"] });
    engine.resumeAfterDecision = () => {};

    await engine.confirmPendingDeletion(pair.id);

    expect(engine.index.getFileById(pair.id, "f1")).toBeUndefined();
    expect(engine.index.getFileById(pair.id, "f2")).toBeDefined();
    const err = engine.index.getError(pair.id, "b.txt");
    expect(err?.permanent).toBe(true);
    expect(err?.error).toMatch(/refused/);
    expect(engine.index.getError(pair.id, "a.txt")).toBeUndefined();
    expect(engine.logs.some((l) => /Deleted 2 files/.test(l.message))).toBe(false);
    expect(engine.logs.some((l) => /1 of 2/.test(l.message))).toBe(true);
  });

  // Audit F25 (fuzz seed 7): an edit here of a file another device deleted or
  // moved (a two-way move is a delete and a new upload) used to ask the server
  // for a version of a file it no longer has, every cycle, and sit on the Sync
  // page as an error. The edit is kept and sent as a new file instead.
  it("an update of a file the server no longer has is sent again as a new file, and the edit is kept", async () => {
    const { engine, pair, rt } = withEngine();
    writeFileSync(join(dataDir, "a.txt"), "edited here");
    engine.index.upsertFile(pair.id, record("f1", "a.txt"));
    const asked: unknown[] = [];
    engine.client.uploadFile = async (_p, _ws, _folder, _region, fileId) => {
      asked.push(fileId ?? null);
      if (fileId) throw new VersionTargetGoneError(fileId);
      return { fileId: "f_new", name: "a.txt", version: 1, updatedAt: 5 };
    };
    engine.tryDeltaUpload = async () => null;

    await engine.uploadLocalFile(rt, join(dataDir, "a.txt"), "a.txt");

    expect(asked).toEqual(["f1", null]);
    expect(engine.index.getFileById(pair.id, "f1")).toBeUndefined();
    expect(engine.index.getFileById(pair.id, "f_new")?.localPath).toBe("a.txt");
    expect(engine.index.getError(pair.id, "a.txt")).toBeUndefined();
    expect(engine.logs.some((l) => /deleted on the server while it was edited here/.test(l.message))).toBe(true);
  });

  // Audit F24 (fuzz seed 4): a file another device deleted first is in the
  // server's trash already. It is gone all the same: its row goes, and the
  // Sync page shows no refusal to retry.
  it("a confirm whose file another device deleted first drops the row without a refusal", async () => {
    const { engine, pair, rt } = withEngine();
    engine.index.upsertFile(pair.id, record("f1", "a.txt"));
    engine.index.upsertFile(pair.id, record("f2", "b.txt"));
    heldAB(engine, rt);
    engine.client.deleteFilesBatch = async () => ({ deleted: 1, deletedIds: ["f1"], alreadyGoneIds: ["f2"] });
    engine.resumeAfterDecision = () => {};

    await engine.confirmPendingDeletion(pair.id);

    expect(engine.index.getFileById(pair.id, "f1")).toBeUndefined();
    expect(engine.index.getFileById(pair.id, "f2")).toBeUndefined();
    expect(engine.index.getError(pair.id, "a.txt")).toBeUndefined();
    expect(engine.index.getError(pair.id, "b.txt")).toBeUndefined();
    expect(engine.logs.some((l) => /Deleted 2 files/.test(l.message))).toBe(true);
  });

  it("a full confirm drops every row and claims the full count", async () => {
    const { engine, pair, rt } = withEngine();
    engine.index.upsertFile(pair.id, record("f1", "a.txt"));
    engine.index.upsertFile(pair.id, record("f2", "b.txt"));
    heldAB(engine, rt);
    engine.client.deleteFilesBatch = async () => ({ deleted: 2, deletedIds: ["f1", "f2"] });
    engine.resumeAfterDecision = () => {};

    await engine.confirmPendingDeletion(pair.id);

    expect(engine.index.getFileById(pair.id, "f1")).toBeUndefined();
    expect(engine.index.getFileById(pair.id, "f2")).toBeUndefined();
    expect(engine.logs.some((l) => /Deleted 2 files from the cloud/.test(l.message))).toBe(true);
  });

  it("a 403 on a queued move is permanent: no delete + re-upload fallback, no retry, error on both paths", async () => {
    const { engine, pair, rt } = withEngine();
    const rec = record("f1", "old.txt");
    engine.index.upsertFile(pair.id, rec);
    let moves = 0;
    engine.client.moveFile = async () => { moves++; throw refused("You don't have permission to move files"); };
    engine.client.renameFile = async () => { moves++; throw refused("You don't have permission to rename files"); };
    const op = { kind: "move-remote", fromRelPath: "old.txt", toRelPath: "sub/new.txt", remoteId: "f1" };
    engine.index.upsertFolder(pair.id, { remoteId: "folder-sub", remoteName: "sub", remoteParentId: null, localPath: "sub", syncedAt: 1 });

    engine.index.enqueueOps(pair.id, [{ kind: op.kind, payload: op }], Date.now());
    await engine.executeQueuedOps(rt, engine.index.popPendingOps(pair.id, 10, Date.now()));

    // The row still says the server copy is at old.txt, because it is.
    expect(engine.index.getFileById(pair.id, "f1")?.localPath).toBe("old.txt");
    // Kept, visible, not requeued.
    expect(engine.index.countOpsByState(pair.id, "failed")).toBe(1);
    expect(engine.index.countOpsByState(pair.id, "pending")).toBe(0);
    // Both paths carry the refusal: the new one so the file is not re-uploaded
    // as a duplicate, the old one so the server copy is not deleted.
    for (const rel of ["sub/new.txt", "old.txt"]) {
      const err = engine.index.getError(pair.id, rel);
      expect(err?.permanent).toBe(true);
      expect(err?.error).toMatch(/permission to move files/);
    }

    // Re-planned next cycle, the move is skipped before it reaches the server.
    engine.index.enqueueOps(pair.id, [{ kind: op.kind, payload: op }], Date.now());
    await engine.executeQueuedOps(rt, engine.index.popPendingOps(pair.id, 10, Date.now()));
    expect(moves).toBe(1);
  });

  it("a transient move failure is listed and left to the next scan, not put back in the queue being emptied", async () => {
    const { engine, pair, rt } = withEngine();
    engine.index.upsertFile(pair.id, record("f1", "old.txt"));
    // Same folder, new name: only the rename call is made.
    engine.client.renameFile = async () => { throw new Error("socket hang up"); };
    (engine.client as any).getWorkspaceRegion = async () => "eu"; // only this one call broke
    const op = { kind: "move-remote", fromRelPath: "old.txt", toRelPath: "new.txt", remoteId: "f1" };

    engine.index.enqueueOps(pair.id, [{ kind: op.kind, payload: op }], Date.now());
    await engine.executeQueuedOps(rt, engine.index.popPendingOps(pair.id, 10, Date.now()));

    expect(engine.index.countOpsByState(pair.id, "pending")).toBe(0);
    expect(engine.index.getError(pair.id, "new.txt")).toMatchObject({ error: "socket hang up", permanent: false });
    // The base row still says where the server has it: that is what the next
    // scan recognises the rename by.
    expect(engine.index.getFileById(pair.id, "f1")!.localPath).toBe("old.txt");
  });
});

// ── A held deletion stores the exact set; confirm only ever shrinks it ──
import { mkdirSync, writeFileSync } from "node:fs";

describe("held mass deletion: the exact set, shrunk never grown at confirm", () => {
  beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), "dosya-sync-held-")); });
  afterEach(() => { closeSyncIndex(); rmSync(dataDir, { recursive: true, force: true }); });

  type Held = NonNullable<Rt["pendingDeletion"]>;
  const hold = async (engine: any, rt: Rt, files: { remoteId: string; localPath: string }[], folders: string[] = []) =>
    engine.holdPendingDeletion(rt, { files, folders });
  const capture = (engine: EngineInternals) => {
    const asked: string[] = [];
    engine.client.deleteFilesBatch = async (_ws, ids) => { asked.push(...ids); return { deleted: ids.length, deletedIds: ids }; };
    return asked;
  };

  it("a hold keeps the count, a 1,000-path sample, and the exact set in the index", async () => {
    const { engine, pair, rt } = withEngine();
    const files = Array.from({ length: 1500 }, (_, i) => ({ remoteId: `f${i}`, localPath: `big/${i}.txt` }));
    await hold(engine, rt, files, ["big"]);
    const held = rt.pendingDeletion as Held;
    expect(held.count).toBe(1500);
    expect(held.sample).toHaveLength(1000);
    expect(engine.index.countHeldDeletions(pair.id)).toBe(1500);
    expect(engine.index.countHeldDeletions(pair.id, "folder")).toBe(1);
    expect(rt.status).toBe("needs-confirmation");
    expect((engine as any).pendingDeletionStatus(rt).count).toBe(1500);
  });

  // Review round 2, finding 1 (ported proof): 1,600 single-file deletes in a
  // folder of 3,000 tracked rows, 1,200 of which were adopted from the server
  // and never downloaded. The old hold folded the deletes into a "files-in"
  // root and re-derived "every tracked file here missing from disk" at
  // confirm: 2,800, then a re-ask, then a second confirm deleted the 1,200
  // files that had never been on this computer.
  it("confirm deletes only what was held, never the folder's never-downloaded rows", async () => {
    const { engine, pair, rt } = withEngine();
    mkdirSync(join(dataDir, "Photos"));
    const tracked = Array.from({ length: 3000 }, (_, i) => ({ remoteId: `r${i}`, localPath: `Photos/p${String(i).padStart(4, "0")}.jpg` }));
    tracked.forEach((f, i) => {
      engine.index.upsertFile(pair.id, { ...record(f.remoteId, f.localPath), localMtimeMs: i < 1800 ? 1000 : 0 });
    });
    engine.index.upsertFolder(pair.id, { remoteId: "d", remoteName: "Photos", remoteParentId: null, localPath: "Photos", syncedAt: 1 });
    // On disk: 1,600..1,799 (the user deleted 0..1,599; 1,800+ never came down).
    for (let i = 1600; i < 1800; i++) writeFileSync(join(dataDir, tracked[i].localPath), "x");
    const events = tracked.slice(0, 1600).map((f) => ({ type: "unlink" as const, relPath: f.localPath }));
    const { collectLocalDeletions } = await import("./deletion-guard");
    const held = collectLocalDeletions(events, (engine as any).indexSnapshot(rt));
    await (engine as any).holdPendingDeletion(rt, held, events);
    expect(rt.pendingDeletion?.count).toBe(1600);
    const asked = capture(engine);
    engine.resumeAfterDecision = () => {};
    await engine.confirmPendingDeletion(pair.id);
    // A second confirm, as the old re-ask invited, must have nothing to add.
    rt.pendingDeletion && (await engine.confirmPendingDeletion(pair.id));
    expect(asked.length).toBe(1600);
    expect(asked.filter((id) => Number(id.slice(1)) >= 1600)).toEqual([]);
    expect(engine.index.countFiles(pair.id)).toBe(1400);
    expect(engine.logs.some((l) => /changed while waiting|decide again/.test(l.message))).toBe(false);
  });

  it("confirm deletes the held tree, folders included", async () => {
    const { engine, pair, rt } = withEngine();
    const files = Array.from({ length: 20 }, (_, i) => record(`f${i}`, `big/sub/${i}.txt`));
    for (const f of files) engine.index.upsertFile(pair.id, f);
    engine.index.upsertFolder(pair.id, { remoteId: "d1", remoteName: "big", remoteParentId: null, localPath: "big", syncedAt: 1 });
    engine.index.upsertFolder(pair.id, { remoteId: "d2", remoteName: "sub", remoteParentId: "d1", localPath: "big/sub", syncedAt: 1 });
    engine.index.upsertFile(pair.id, record("keep", "other.txt"));
    holdExact(engine, rt, files, ["big", "big/sub"]);
    const asked = capture(engine);
    engine.resumeAfterDecision = () => {};
    await engine.confirmPendingDeletion(pair.id);
    expect(asked.sort()).toEqual(files.map((f) => f.remoteId).sort());
    expect(engine.index.getFolder(pair.id, "big")).toBeUndefined();
    expect(engine.index.getFolder(pair.id, "big/sub")).toBeUndefined();
    expect(engine.index.getFileById(pair.id, "keep")).toBeDefined();
    expect(engine.index.countHeldDeletions(pair.id)).toBe(0);
  });

  it("a tree that is back on disk (a drive plugged in again) deletes nothing", async () => {
    const { engine, pair, rt } = withEngine();
    const files = Array.from({ length: 20 }, (_, i) => record(`f${i}`, `big/${i}.txt`));
    for (const f of files) engine.index.upsertFile(pair.id, f);
    mkdirSync(join(dataDir, "big"));
    for (const f of files) writeFileSync(join(dataDir, f.localPath), "x");
    holdExact(engine, rt, files, ["big"]);
    const asked = capture(engine);
    let resumed = 0;
    engine.resumeAfterDecision = () => { resumed++; };
    await engine.confirmPendingDeletion(pair.id);
    expect(asked).toEqual([]);
    expect(resumed).toBe(1);
    expect(rt.pendingDeletion).toBeNull();
    expect(engine.index.countFiles(pair.id)).toBe(20);
  });

  it("files that came back shrink the set: the rest is deleted without asking again", async () => {
    const { engine, pair, rt } = withEngine();
    const files = Array.from({ length: 20 }, (_, i) => record(`f${i}`, `f${i}.txt`));
    for (const f of files) engine.index.upsertFile(pair.id, f);
    for (let i = 0; i < 10; i++) writeFileSync(join(dataDir, `f${i}.txt`), "back");
    holdExact(engine, rt, files);
    const asked = capture(engine);
    let resumed = 0;
    engine.resumeAfterDecision = () => { resumed++; };
    await engine.confirmPendingDeletion(pair.id);
    expect(asked.sort()).toEqual(files.slice(10).map((f) => f.remoteId).sort());
    expect(resumed).toBe(1);
    expect(rt.pendingDeletion).toBeNull();
    expect(engine.logs.some((l) => /Kept 10 of the 20/.test(l.message))).toBe(true);
    expect(engine.logs.some((l) => /decide again|changed while waiting/.test(l.message))).toBe(false);
  });

  it("a held file that was retracked elsewhere or untracked is not deleted", async () => {
    const { engine, pair, rt } = withEngine();
    engine.index.upsertFile(pair.id, record("moved", "a.txt"));
    engine.index.upsertFile(pair.id, record("gone", "b.txt"));
    engine.index.upsertFile(pair.id, record("del", "c.txt"));
    holdExact(engine, rt, [{ remoteId: "moved", localPath: "a.txt" }, { remoteId: "gone", localPath: "b.txt" }, { remoteId: "del", localPath: "c.txt" }]);
    engine.index.upsertFile(pair.id, record("moved", "elsewhere/a.txt"));
    engine.index.deleteFileById(pair.id, "gone");
    const asked = capture(engine);
    engine.resumeAfterDecision = () => {};
    await engine.confirmPendingDeletion(pair.id);
    expect(asked).toEqual(["del"]);
  });

  it("a confirm that fails half way keeps the unhandled rest held", async () => {
    const { engine, pair, rt } = withEngine();
    const files = Array.from({ length: 30 }, (_, i) => record(`f${i}`, `f${i}.txt`));
    for (const f of files) engine.index.upsertFile(pair.id, f);
    holdExact(engine, rt, files);
    (engine as any).heldConfirmPage = 10;
    let calls = 0;
    engine.client.deleteFilesBatch = async (_ws, ids) => {
      if (++calls === 2) throw new Error("network down");
      return { deleted: ids.length, deletedIds: ids };
    };
    await expect(engine.confirmPendingDeletion(pair.id)).rejects.toThrow("network down");
    expect(rt.status).toBe("needs-confirmation");
    expect(rt.pendingDeletion?.count).toBe(20);
    expect(engine.index.countHeldDeletions(pair.id)).toBe(20);
    expect(engine.index.countFiles(pair.id)).toBe(20);
  });

  it("a sync folder that cannot be read keeps the question open", async () => {
    const { engine, pair, rt } = withEngine();
    engine.index.upsertFile(pair.id, record("f1", "a.txt"));
    rt.pair.localPath = join(dataDir, "unplugged");
    const held = holdExact(engine, rt, [{ remoteId: "f1", localPath: "a.txt" }]);
    const asked = capture(engine);
    await engine.confirmPendingDeletion(pair.id);
    expect(asked).toEqual([]);
    expect(rt.pendingDeletion).toBe(held);
    expect(rt.status).toBe("needs-confirmation");
  });

  it("dismiss forgets the held set", async () => {
    const { engine, pair, rt } = withEngine();
    holdExact(engine, rt, [{ remoteId: "f1", localPath: "a.txt" }]);
    engine.resumeAfterDecision = () => {};
    await (engine as any).dismissPendingDeletion(pair.id);
    expect(engine.index.countHeldDeletions(pair.id)).toBe(0);
  });
});

// ── "Tracked and missing" is not "deleted" when the file never came down ──

describe("never-materialised rows never become cloud deletes", () => {
  beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), "dosya-sync-nevermat-")); });
  afterEach(() => { closeSyncIndex(); rmSync(dataDir, { recursive: true, force: true }); });

  it("delete-remote skips an adopted row and a row with an open download error", async () => {
    const { engine, pair, rt } = withEngine();
    const adopted = { ...record("a", "adopted.txt"), localMtimeMs: 0 };
    const failed = record("b", "failed.txt");
    engine.index.upsertFile(pair.id, adopted);
    engine.index.upsertFile(pair.id, failed);
    engine.index.upsertError(pair.id, { filePath: "failed.txt", error: "Download failed (502)", retryCount: 1, lastAttemptAt: 1, permanent: false });
    const deleted: string[] = [];
    engine.client.deleteFile = async (id) => { deleted.push(id); };
    await engine.executeActions(rt, [
      { type: "delete-remote", remoteId: "a", record: adopted },
      { type: "delete-remote", remoteId: "b", record: failed },
    ]);
    expect(deleted).toEqual([]);
    expect(engine.index.getFileById(pair.id, "a")).toBeDefined();
    expect(engine.index.getFileById(pair.id, "b")).toBeDefined();
  });

  it("the deletion guard's view leaves never-downloaded rows out of a removed folder", async () => {
    const { engine, pair, rt } = withEngine();
    engine.index.upsertFile(pair.id, record("seen", "dir/seen.txt"));
    engine.index.upsertFile(pair.id, { ...record("adopted", "dir/adopted.txt"), localMtimeMs: 0 });
    const { collectLocalDeletions } = await import("./deletion-guard");
    const got = collectLocalDeletions([{ type: "unlinkDir", relPath: "dir" }], (engine as any).indexSnapshot(rt));
    expect(got.files.map((f) => f.remoteId)).toEqual(["seen"]);
  });
});

// ── Final review 2026-11-28: an unrelated error row must not block a delete ──
//
// Any open error that was not a server refusal counted as "never downloaded",
// so a file whose edit failed to upload and was then deleted never had the
// delete sent, with no message. Two-way never retried it (the planner kept
// planning delete-remote) and only push pruned the ledger. Only error kinds
// that mean "never written here" protect now, a skipped delete leaves a
// visible row, and a real file dated 1970 (mtime 0) is no longer read as the
// adoption sentinel.

describe("the deletion gate: only never-written errors keep a cloud copy", () => {
  beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), "dosya-sync-gate-")); });
  afterEach(() => { closeSyncIndex(); rmSync(dataDir, { recursive: true, force: true }); });

  type Gate = EngineInternals & {
    uploadLocalFile: (rt: Rt, abs: string, rel: string) => Promise<void>;
    handleLocalChanges: (pairId: string, events: { type: string; path: string }[]) => Promise<void>;
    emitStatus: () => void;
  };

  // The reviewer's proof test, kept as found: an older row (no kind) for an
  // edit whose upload failed, then the file is deleted.
  it("an unrelated failed-upload error row does not block a real local deletion", async () => {
    const { engine, pair, rt } = withEngine();
    const rec = { ...record("f1", "a.txt"), localMtimeMs: 1_700_000_000_000 };
    engine.index.upsertFile(pair.id, rec);
    engine.index.upsertError(pair.id, { filePath: "a.txt", error: "Upload failed: fetch failed (ECONNRESET)", retryCount: 1, lastAttemptAt: Date.now(), permanent: false });
    let calls = 0;
    engine.client.deleteFile = async () => { calls++; };
    await engine.executeActions(rt, [{ type: "delete-remote", remoteId: "f1", record: rec }]);
    expect(calls).toBe(1);
    expect(engine.index.getFileById(pair.id, "f1")).toBeUndefined();
    expect(engine.index.getError(pair.id, "a.txt")).toBeUndefined();
  });

  it("two-way: an edit whose upload failed, then deleted, sends the delete", async () => {
    const { engine, pair, rt } = withEngine();
    const gate = engine as unknown as Gate;
    const abs = join(dataDir, "a.txt");
    writeFileSync(abs, "edited!!!!");
    const rec = { ...record("f1", "a.txt"), localMtimeMs: 1_700_000_000_000 };
    engine.index.upsertFile(pair.id, rec);
    gate.uploadLocalFile = async () => { throw new Error("fetch failed (ECONNRESET)"); };
    await engine.executeActions(rt, [{ type: "upload-update", localPath: abs, existingRecord: rec, stat: { sizeBytes: 10, mtimeMs: 1, isDirectory: false } } as unknown as SyncAction]);
    expect(engine.index.getError(pair.id, "a.txt")?.kind).toBe("upload");
    unlinkSync(abs);
    const deleted: string[] = [];
    engine.client.deleteFile = async (id) => { deleted.push(id); };
    await engine.executeActions(rt, [{ type: "delete-remote", remoteId: "f1", record: rec }]);
    expect(deleted).toEqual(["f1"]);
    expect(engine.index.getFileById(pair.id, "f1")).toBeUndefined();
  });

  it("push: an edit whose upload failed, then deleted, sends the delete", async () => {
    const { engine, pair, rt } = withEngine();
    pair.syncMode = "push";
    const gate = engine as unknown as Gate;
    gate.emitStatus = () => {};
    const abs = join(dataDir, "a.txt");
    writeFileSync(abs, "edited!!!!");
    engine.index.upsertFile(pair.id, { ...record("f1", "a.txt"), localMtimeMs: 1_700_000_000_000 });
    gate.uploadLocalFile = async () => { throw new Error("Upload timed out"); };
    engine.client.getWorkspaceRegion = async () => "auto"; // the server itself answers
    await gate.handleLocalChanges(pair.id, [{ type: "change", path: abs }]);
    expect(engine.index.getError(pair.id, "a.txt")?.kind).toBe("upload");
    unlinkSync(abs);
    const deleted: string[] = [];
    engine.client.deleteFile = async (id) => { deleted.push(id); };
    await gate.handleLocalChanges(pair.id, [{ type: "unlink", path: abs }]);
    expect(deleted).toEqual(["f1"]);
  });

  it("a never-downloaded row is still kept, now with a visible row and a log line", async () => {
    const { engine, pair, rt } = withEngine();
    const adopted = { ...record("a", "adopted.txt"), localMtimeMs: 0 };
    const failed = record("b", "failed.txt");
    engine.index.upsertFile(pair.id, adopted);
    engine.index.upsertFile(pair.id, failed);
    engine.index.upsertError(pair.id, { filePath: "failed.txt", error: "Download failed: HTTP 502", retryCount: 1, lastAttemptAt: 1234, permanent: false, kind: "download" });
    const deleted: string[] = [];
    engine.client.deleteFile = async (id) => { deleted.push(id); };
    for (let i = 0; i < 3; i++) {
      await engine.executeActions(rt, [
        { type: "delete-remote", remoteId: "a", record: adopted },
        { type: "delete-remote", remoteId: "b", record: failed },
      ]);
    }
    expect(deleted).toEqual([]);
    const a = engine.index.getError(pair.id, "adopted.txt");
    const b = engine.index.getError(pair.id, "failed.txt");
    expect(a?.error).toMatch(/^Deletion not sent: /);
    expect(b?.error).toMatch(/^Deletion not sent: /);
    // The download error's kind and age carry over: still protected, still prunable.
    expect(b?.kind).toBe("download");
    expect(b?.lastAttemptAt).toBe(1234);
    // Said once, not every pass.
    expect(engine.logs.filter((l) => /never fully downloaded/.test(l.message))).toHaveLength(2);
  });

  it("push: a never-downloaded row's unlink is kept, with a visible row", async () => {
    const { engine, pair } = withEngine();
    pair.syncMode = "push";
    const gate = engine as unknown as Gate;
    gate.emitStatus = () => {};
    engine.index.upsertFile(pair.id, { ...record("a", "adopted.txt"), localMtimeMs: 0 });
    const deleted: string[] = [];
    engine.client.deleteFile = async (id) => { deleted.push(id); };
    await gate.handleLocalChanges(pair.id, [{ type: "unlink", path: join(dataDir, "adopted.txt") }]);
    expect(deleted).toEqual([]);
    expect(engine.index.getError(pair.id, "adopted.txt")?.error).toMatch(/^Deletion not sent: /);
  });

  it("a file dated 1970 (mtime 0) that was synced sends its delete", async () => {
    const { engine, pair, rt } = withEngine();
    const gate = engine as unknown as Gate;
    const abs = join(dataDir, "old.txt");
    writeFileSync(abs, "0123456789");
    utimesSync(abs, 0, 0);
    expect(statSync(abs).mtimeMs).toBe(0);
    // The record a real transfer writes: the stat, 1970 and all.
    engine.index.upsertFile(pair.id, { ...record("f9", "old.txt"), localMtimeMs: statSync(abs).mtimeMs, onDisk: true });
    const stored = engine.index.getFileById(pair.id, "f9")!;
    expect(stored.localMtimeMs).toBe(0);
    expect(stored.onDisk).toBe(true);
    unlinkSync(abs);
    const deleted: string[] = [];
    engine.client.deleteFile = async (id) => { deleted.push(id); };
    await engine.executeActions(rt, [{ type: "delete-remote", remoteId: "f9", record: stored }]);
    expect(deleted).toEqual(["f9"]);
    void gate;
  });

  it("an upload of a file dated 1970 records it as on disk", async () => {
    const { engine, pair, rt } = withEngine();
    const abs = join(dataDir, "old.txt");
    writeFileSync(abs, "0123456789");
    utimesSync(abs, 0, 0);
    const client = engine.client as unknown as Record<string, unknown>;
    client.uploadFile = async () => ({ fileId: "f7", name: "old.txt", version: 1, updatedAt: 2 });
    client.setFileSyncFlag = async () => {};
    const internals = engine as unknown as Record<string, unknown> & { uploadLocalFile: Gate["uploadLocalFile"] };
    internals.tryDeltaUpload = async () => null;
    internals.recordBlocks = async () => {};
    internals.emitStatus = () => {};
    await internals.uploadLocalFile(rt, abs, "old.txt");
    const stored = engine.index.getFileById(pair.id, "f7");
    expect(stored?.localMtimeMs).toBe(0);
    expect(stored?.onDisk).toBe(true);
  });
});
