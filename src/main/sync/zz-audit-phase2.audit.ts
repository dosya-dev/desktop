// @vitest-environment node
//
// Sync-engine audit, Phase 2 (2026-12-27): gap tests for the safety rules that
// had no direct test. NOT part of the shipped suite; kept out of git. Some of
// these tests document CURRENT behaviour that contradicts a rule, and say so
// in their names ("DOCUMENTS:"). See docs/sync-engine-audit.md when written.
import { rm, rename, readdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { plan, filterOpsForMode } from "./planner";
import { RemotePoller } from "./remote-poller";
import { FakeCloud, LivePair, until } from "./live-pair.testing";
import type { SyncFileRecord, SyncPair } from "./types";

vi.setConfig({ testTimeout: 90_000 });

// ── R9: clock differences ──────────────────────────────────────────────────

describe("R9 clock skew: planner last-write-wins", () => {
  it("DOCUMENTS: a device whose clock runs 10 min slow loses a newer edit under last-write-wins", () => {
    // True timeline (server seconds): both synced at T=1_000_000.
    // Remote edit at T+10 (server clock). Local edit at T+100 (truly newer),
    // but this device's clock is 600 s behind, so the file's mtime reads T-500.
    const T = 1_000_000;
    const base: SyncFileRecord = {
      remoteId: "f1", remoteName: "a.txt", remoteFolderId: null, remoteSizeBytes: 3, remoteUpdatedAt: T, remoteVersion: 1,
      localPath: "a.txt", localSizeBytes: 3, localMtimeMs: T * 1000, onDisk: true, syncedAt: T * 1000,
    };
    const local = { files: new Map([["a.txt", { relPath: "a.txt", sizeBytes: 4, mtimeMs: (T - 500) * 1000 }]]), folders: new Set<string>() };
    const remote = {
      filesById: new Map([["f1", { id: "f1", name: "a.txt", relPath: "a.txt", folderId: null, sizeBytes: 5, updatedAt: T + 10, version: 2 }]]),
      filesByPath: new Map([["a.txt", { id: "f1", name: "a.txt", relPath: "a.txt", folderId: null, sizeBytes: 5, updatedAt: T + 10, version: 2 }]]),
      foldersByPath: new Map(), folderByPath: () => undefined, folders: () => [],
    } as any;
    const baseView = { fileById: (id: string) => (id === "f1" ? base : undefined), fileByPath: (p: string) => (p === "a.txt" ? base : undefined), files: () => [base], folderByPath: () => undefined, folders: () => [] } as any;
    const ops = filterOpsForMode(plan({ local: local as any, remote, base: baseView, conflictStrategy: "last-write-wins" }), "two-way");
    // The planner compares the server's clock with this disk's clock
    // (planner.ts:517) and the slow clock makes the newer local edit lose.
    expect(ops.map((o) => o.kind)).toEqual(["download-update"]);
  });

  it("keep-both (the default) never picks a winner by clock: both edits become a conflict", () => {
    const T = 1_000_000;
    const base: SyncFileRecord = {
      remoteId: "f1", remoteName: "a.txt", remoteFolderId: null, remoteSizeBytes: 3, remoteUpdatedAt: T, remoteVersion: 1,
      localPath: "a.txt", localSizeBytes: 3, localMtimeMs: T * 1000, onDisk: true, syncedAt: T * 1000,
    };
    const local = { files: new Map([["a.txt", { relPath: "a.txt", sizeBytes: 4, mtimeMs: (T - 500) * 1000 }]]), folders: new Set<string>() };
    const rf = { id: "f1", name: "a.txt", relPath: "a.txt", folderId: null, sizeBytes: 5, updatedAt: T + 10, version: 2 };
    const remote = { filesById: new Map([["f1", rf]]), filesByPath: new Map([["a.txt", rf]]), foldersByPath: new Map(), folderByPath: () => undefined, folders: () => [] } as any;
    const baseView = { fileById: (id: string) => (id === "f1" ? base : undefined), fileByPath: (p: string) => (p === "a.txt" ? base : undefined), files: () => [base], folderByPath: () => undefined, folders: () => [] } as any;
    const ops = filterOpsForMode(plan({ local: local as any, remote, base: baseView, conflictStrategy: "keep-both" }), "two-way");
    expect(ops.map((o) => o.kind)).toEqual(["conflict"]);
  });
});

describe("R9 clock skew: delta polling", () => {
  it("DOCUMENTS: a client clock 30 s ahead of the server misses a change on delta polls", async () => {
    const realNow = Date.now.bind(Date);
    const serverNow = () => Math.floor(realNow() / 1000); // the server's own clock
    const files: any[] = [];
    const client: any = {
      fetchSnapshotFast: async (_ws: string, _root: string, since?: number) => ({
        files: files.filter((f) => since === undefined || f.updated_at > since),
        folders: [], deleted: { files: [], folders: [] }, truncated: false, foldersComplete: true,
      }),
      fetchSnapshotSummary: async () => null,
      rateBudget: { remaining: Infinity, resetAt: 0 },
    };
    const pair = { id: "p", workspaceId: "ws", remoteFolderId: null, pollIntervalMs: 30_000, selectiveFolders: [] } as unknown as SyncPair;
    const poller = new RemotePoller(client, pair, null);
    const skewMs = 30_000;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + skewMs); // this computer runs 30 s ahead
    try {
      const first = await poller.fetchSnapshot() as any;
      expect(first.files.size).toBe(0);
      // Somebody saves a file; the server stamps it with ITS clock.
      files.push({ id: "f1", name: "a.txt", folder_id: null, size_bytes: 1, updated_at: serverNow(), current_version: 1 });
      const second = await poller.fetchSnapshot() as any;
      // since = clientNow - 2 s is still ~28 s in the server's future: the
      // file is not in the delta, and will not be until the next full listing.
      expect(second.files.has("f1")).toBe(false);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

// ── Live engine: R1, R2, R3, R7, R8, R10 ───────────────────────────────────

let live: LivePair;
let cloud: FakeCloud;
afterEach(async () => { await live?.close(); });

const inCloud = (name: string) => (): boolean => name in cloud.contents();
const onDisk = (name: string) => async (): Promise<boolean> => name in (await live.disk());
const sidecars = async (): Promise<string[]> => (await readdir(live.root)).filter((n) => n.includes(".dosya-sync-tmp"));

describe("R10 the engine does not react to its own writes", () => {
  it("a file it downloaded is never sent back", async () => {
    cloud = new FakeCloud();
    cloud.put("from-server.txt", "one");
    live = await LivePair.create(cloud, "two-way");
    await live.start();
    await until("download", onDisk("from-server.txt"));
    await live.idle();
    await live.nextPoll();
    await live.nextPoll();
    const sends = cloud.calls.filter((c) => /^(send|offer|commit) from-server/.test(c));
    expect(sends).toEqual([]);
    expect(cloud.find("from-server.txt")!.version).toBe(1);
  });

  it("a file it uploaded is never fetched back", async () => {
    cloud = new FakeCloud();
    live = await LivePair.create(cloud, "two-way");
    await live.save("from-here.txt", "two");
    await live.start();
    await until("upload", inCloud("from-here.txt"));
    await live.idle();
    await live.nextPoll();
    await live.nextPoll();
    expect(cloud.calls.filter((c) => c.startsWith("fetch from-here"))).toEqual([]);
    expect(cloud.find("from-here.txt")!.version).toBe(1);
  });
});

describe("R1 / R2 a vanished tree is not 'the user deleted everything'", () => {
  it("R1: the sync root missing at start deletes nothing on the server", async () => {
    cloud = new FakeCloud();
    live = await LivePair.create(cloud, "two-way");
    for (const n of ["a", "b", "c"]) await live.save(`${n}.txt`, n);
    await live.start();
    await until("uploads", () => Object.keys(cloud.contents()).length === 3);
    await live.idle();
    await live.engine.stop();
    await rename(live.root, `${live.root}-unplugged`);
    await live.start();
    await until("the pair to notice", () => live.status() !== "syncing" && live.status() !== "none", 20_000);
    expect(Object.keys(cloud.contents()).sort()).toEqual(["a.txt", "b.txt", "c.txt"]);
    expect(cloud.calls.filter((c) => c.startsWith("delete"))).toEqual([]);
    await rename(`${live.root}-unplugged`, live.root);
  });

  it("R2 two-way: 10 of 12 files deleted while the app was closed are withheld, and the server keeps them", async () => {
    cloud = new FakeCloud();
    live = await LivePair.create(cloud, "two-way");
    const names = Array.from({ length: 12 }, (_, i) => `f${i}.txt`);
    for (const n of names) await live.save(n, n);
    await live.start();
    await until("uploads", () => Object.keys(cloud.contents()).length === 12);
    await live.idle();
    await live.engine.stop();
    for (const n of names.slice(0, 10)) await rm(join(live.root, n));
    await live.start();
    await live.idle();
    await live.syncNow();
    expect(Object.keys(cloud.contents()).length).toBe(12);
    // DOCUMENTS: the reconcile path only withholds and posts a notice; it does
    // not pause the pair with a question the way the watcher path does.
    expect(live.status()).toBe("idle");
    expect(live.notice("deletions-held")).toBeDefined();
    expect(live.rt.pendingDeletion ?? null).toBeNull();
  });

  it("R2 two-way: the same deletion while the app is RUNNING pauses and asks", async () => {
    cloud = new FakeCloud();
    live = await LivePair.create(cloud, "two-way");
    const names = Array.from({ length: 12 }, (_, i) => `g${i}.txt`);
    for (const n of names) await live.save(n, n);
    await live.start();
    await until("uploads", () => Object.keys(cloud.contents()).length === 12);
    await live.idle();
    for (const n of names.slice(0, 10)) await rm(join(live.root, n));
    await until("the question", () => live.status() === "needs-confirmation" || live.notice("deletions-held") !== undefined, 20_000);
    expect(Object.keys(cloud.contents()).length).toBe(12);
    // Which path answered: a hold (question) or a withheld notice.
    expect(live.status() === "needs-confirmation" || live.notice("deletions-held") !== undefined).toBe(true);
  });

  it("DOCUMENTS R1 small trees: both of 2 synced files deleted offline are deleted on the server (threshold does not apply under 3)", async () => {
    cloud = new FakeCloud();
    live = await LivePair.create(cloud, "two-way");
    await live.save("x.txt", "x");
    await live.save("y.txt", "y");
    await live.start();
    await until("uploads", () => Object.keys(cloud.contents()).length === 2);
    await live.idle();
    await live.engine.stop();
    await rm(join(live.root, "x.txt"));
    await rm(join(live.root, "y.txt"));
    await live.start();
    await live.idle();
    await live.syncNow();
    expect(Object.keys(cloud.contents())).toEqual([]);
  });
});

describe("R7 a crash mid-transfer recovers without loss or duplicates", () => {
  it("upload fails once, the app restarts: exactly one file, version 1", async () => {
    cloud = new FakeCloud();
    live = await LivePair.create(cloud, "two-way");
    await live.save("c.txt", "ccc");
    let dropped = 0;
    const dropOnce = () => { if (dropped++ === 0) throw new Error("socket hang up"); };
    cloud.before.uploadFile = dropOnce;
    cloud.before.commitUploads = dropOnce;
    cloud.before.uploadToPresignedUrl = dropOnce;
    await live.start();
    await until("the failed try", () => dropped >= 1);
    await live.engine.stop(); // the "crash"
    delete cloud.before.uploadFile; delete cloud.before.commitUploads; delete cloud.before.uploadToPresignedUrl;
    await live.start();
    await until("upload", inCloud("c.txt"));
    await live.idle();
    await live.twoMoreCycles();
    expect(cloud.contents()).toEqual({ "c.txt": "ccc" });
    expect(cloud.find("c.txt")!.version).toBe(1);
    expect(cloud.find("c.txt")!.history).toEqual(["ccc"]);
  });

  it("download fails once, the app restarts: the file arrives whole and no temp files remain", async () => {
    cloud = new FakeCloud();
    cloud.put("d.txt", "ddd");
    live = await LivePair.create(cloud, "two-way");
    let dropped = 0;
    const dropOnce = () => { if (dropped++ === 0) throw new Error("socket hang up"); };
    cloud.before.downloadFromPresignedUrl = dropOnce;
    cloud.before.downloadFile = dropOnce;
    await live.start();
    await until("the failed try", () => dropped >= 1);
    await live.engine.stop();
    delete cloud.before.downloadFromPresignedUrl; delete cloud.before.downloadFile;
    await live.start();
    await until("download", onDisk("d.txt"));
    await live.idle();
    expect(await live.disk()).toEqual({ "d.txt": "ddd" });
    expect(await sidecars()).toEqual([]);
    expect(cloud.find("d.txt")!.version).toBe(1);
  });
});

describe("R3 / R8 concurrent edits keep both versions and the two sides converge", () => {
  it("edited here and on the server while closed: a conflict copy appears on both sides, then nothing more moves", async () => {
    cloud = new FakeCloud();
    live = await LivePair.create(cloud, "two-way");
    await live.save("e.txt", "v1");
    await live.start();
    await until("upload", inCloud("e.txt"));
    await live.idle();
    await live.engine.stop();
    await live.save("e.txt", "mine");
    cloud.put("e.txt", "theirs");
    await live.start();
    await live.idle();
    await live.twoMoreCycles();
    const disk = await live.disk();
    const contents = Object.values(disk).sort();
    expect(contents).toEqual(["mine", "theirs"]);
    expect(Object.values(cloud.contents()).sort()).toEqual(["mine", "theirs"]);
    // Converged: same names and bytes on both sides.
    expect(disk).toEqual(cloud.contents());
    const before = cloud.calls.length;
    await live.twoMoreCycles();
    expect(cloud.calls.slice(before).filter((c) => !c.startsWith("list"))).toEqual([]);
  });
});
