// @vitest-environment node
//
// vitest: reconciler.ts's import graph is bundler-style (see vitest.config.ts).
//
// Strix pentest 2026-12-01:
//  - F07: locking a folder made /api/sync/snapshot leave it out with no
//    marker, and every syncing desktop trashed its local copies. The server
//    now names locked folders (`withheld_folder_ids`); nothing under them is
//    deleted locally or uploaded.
//  - F21: the deletion valve was per cycle with a ten-file floor, so a listing
//    that hid just under half every poll (or a single empty listing of a
//    small pair) emptied the tree. It is now proportional with no floor, and
//    cumulative over the pair's recent local deletions.
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mkdir, mkdtemp, rm, stat, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { reconcile, reconcileRemoteOnly } from "./reconciler";
import { localDeletionLedger, noteWithheldFolders } from "./deletion-guard";
import type { BaseView } from "./planner";
import type { RemoteFileInfo, RemoteFolderInfo, SyncAction, SyncFileRecord, SyncFolderRecord, SyncPair } from "./types";

const WS = "ws";
const ROOT_ID = "root";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dosya-withheld-"));
  noteWithheldFolders(WS, ROOT_ID, null);
  localDeletionLedger.clear("pair");
});
afterEach(async () => {
  noteWithheldFolders(WS, ROOT_ID, null);
  localDeletionLedger.clear("pair");
  await rm(dir, { recursive: true, force: true });
});

function pairAt(localPath: string): SyncPair {
  return {
    id: "pair", workspaceId: WS, workspaceName: "W", remoteFolderId: ROOT_ID, remoteFolderName: "Root",
    localPath, selectiveFolders: [], excludedPatterns: [], region: "auto", pollIntervalMs: 60_000,
    syncMode: "two-way", conflictStrategy: "last-write-wins", enabled: true, createdAt: 0,
  } as SyncPair;
}

interface Fixture {
  pair: SyncPair;
  base: BaseView;
  remoteFiles: Map<string, RemoteFileInfo>;
  remoteFolders: Map<string, RemoteFolderInfo>;
}

/** A synced tree: every file on disk, tracked, and listed. */
async function syncedTree(files: { id: string; rel: string; folderId: string | null }[], folders: { id: string; rel: string }[]): Promise<Fixture> {
  const root = join(dir, "root");
  await mkdir(root, { recursive: true });
  const fileRows = new Map<string, SyncFileRecord>();
  const folderRows = new Map<string, SyncFolderRecord>();
  const remoteFiles = new Map<string, RemoteFileInfo>();
  const remoteFolders = new Map<string, RemoteFolderInfo>();
  for (const f of folders) {
    await mkdir(join(root, f.rel), { recursive: true });
    const name = f.rel.split("/").pop()!;
    const parent = f.rel.includes("/") ? folders.find((p) => p.rel === f.rel.slice(0, f.rel.lastIndexOf("/")))!.id : ROOT_ID;
    folderRows.set(f.rel, { remoteId: f.id, remoteName: name, remoteParentId: parent, localPath: f.rel, syncedAt: 1 });
    remoteFolders.set(f.id, { id: f.id, name, parent_id: parent } as RemoteFolderInfo);
  }
  for (const f of files) {
    const abs = join(root, f.rel);
    await writeFile(abs, `bytes of ${f.rel}`);
    const s = await stat(abs);
    const name = f.rel.split("/").pop()!;
    fileRows.set(f.id, {
      remoteId: f.id, remoteName: name, remoteFolderId: f.folderId ?? ROOT_ID, remoteSizeBytes: s.size,
      remoteUpdatedAt: 1, remoteVersion: 1, localPath: f.rel, localSizeBytes: s.size, localMtimeMs: s.mtimeMs,
      syncedAt: 1, onDisk: true,
    });
    remoteFiles.set(f.id, {
      id: f.id, name, size_bytes: s.size, mime_type: null, folder_id: f.folderId ?? ROOT_ID, updated_at: 1, current_version: 1,
    } as RemoteFileInfo);
  }
  const base: BaseView = {
    fileByPath: (key) => [...fileRows.values()].find((r) => r.localPath === key || r.localPath.toLowerCase() === key),
    fileById: (id) => fileRows.get(id),
    files: () => fileRows.values(),
    folderByPath: (key) => folderRows.get(key) ?? [...folderRows.values()].find((r) => r.localPath.toLowerCase() === key),
    folders: () => folderRows.values(),
    count: () => fileRows.size,
  };
  return { pair: pairAt(root), base, remoteFiles, remoteFolders };
}

/** The PoC's tree: keep.txt at the root, two files in "shared". */
async function pocTree(): Promise<Fixture> {
  return syncedTree(
    [
      { id: "f_keep", rel: "keep.txt", folderId: null },
      { id: "f_budget", rel: "shared/budget.xlsx", folderId: "fld_shared" },
      { id: "f_prop", rel: "shared/proposal.docx", folderId: "fld_shared" },
    ],
    [{ id: "fld_shared", rel: "shared" }],
  );
}

/** The listing with a folder (and everything under it) left out, as the server does for a lock. */
function without(fx: Fixture, folderId: string) {
  const files = new Map([...fx.remoteFiles].filter(([, f]) => f.folder_id !== folderId));
  const folders = new Map([...fx.remoteFolders].filter(([id]) => id !== folderId));
  return { files, folders };
}

const kinds = (actions: SyncAction[]) => actions.map((a) => a.type).sort();

describe("F07: a locked folder is not a deletion", () => {
  test("full reconcile: files under a folder the server names as withheld are kept, and nothing is uploaded there", async () => {
    const fx = await pocTree();
    noteWithheldFolders(WS, ROOT_ID, ["fld_shared"]);
    const suppressed: [number, string][] = [];
    const actions = await reconcile(fx.pair, without(fx, "fld_shared"), fx.base, undefined, undefined, undefined,
      (n, why) => suppressed.push([n, why]));
    expect(actions.filter((a) => a.type === "delete-local")).toEqual([]);
    expect(actions.filter((a) => a.type === "upload-new" || a.type === "create-remote-folder")).toEqual([]);
    expect(suppressed).toEqual([[2, "withheld"]]);
  });

  test("remote-only pass: same rule", async () => {
    const fx = await pocTree();
    noteWithheldFolders(WS, ROOT_ID, ["fld_shared"]);
    const suppressed: [number, string][] = [];
    const actions = await reconcileRemoteOnly(fx.pair, without(fx, "fld_shared"), fx.base, undefined,
      (n, why) => suppressed.push([n, why]));
    expect(actions.filter((a) => a.type === "delete-local")).toEqual([]);
    expect(suppressed).toEqual([[2, "withheld"]]);
  });

  test("a locked pair root keeps everything", async () => {
    const fx = await pocTree();
    noteWithheldFolders(WS, ROOT_ID, [ROOT_ID]);
    const actions = await reconcileRemoteOnly(fx.pair, { files: new Map(), folders: new Map() }, fx.base);
    expect(actions.filter((a) => a.type === "delete-local")).toEqual([]);
  });

  test("control: a folder really deleted on the server (no withheld marker) still deletes its local copies", async () => {
    const fx = await pocTree();
    const actions = await reconcile(fx.pair, without(fx, "fld_shared"), fx.base);
    expect(kinds(actions.filter((a) => a.type === "delete-local"))).toEqual(["delete-local", "delete-local"]);
  });
});

describe("F21: the deletion valve is proportional and cumulative", () => {
  test("a pair of ten files is not emptied by one empty listing", async () => {
    const files = Array.from({ length: 10 }, (_, i) => ({ id: `f${i}`, rel: `f${i}.txt`, folderId: null }));
    const fx = await syncedTree(files, []);
    const suppressed: [number, string][] = [];
    const actions = await reconcileRemoteOnly(fx.pair, { files: new Map(), folders: new Map() }, fx.base, undefined,
      (n, why) => suppressed.push([n, why]));
    expect(actions.filter((a) => a.type === "delete-local")).toEqual([]);
    expect(suppressed).toEqual([[10, "over-threshold"]]);
  });

  test("sub-threshold cycles cannot add up: after 27 of 60 went, the next 15 are held", async () => {
    // The PoC's second poll: 33 still tracked, 27 already trashed this window.
    const files = Array.from({ length: 33 }, (_, i) => ({ id: `f${i}`, rel: `f${i}.txt`, folderId: null }));
    const fx = await syncedTree(files, []);
    const listing = { files: new Map([...fx.remoteFiles].slice(15)), folders: new Map() };

    // 15 of 33 is under half on its own: without history it is applied.
    const alone = await reconcileRemoteOnly(fx.pair, listing, fx.base);
    expect(alone.filter((a) => a.type === "delete-local")).toHaveLength(15);

    localDeletionLedger.record("pair", 27);
    const suppressed: [number, string][] = [];
    const held = await reconcileRemoteOnly(fx.pair, listing, fx.base, undefined, (n, why) => suppressed.push([n, why]));
    expect(held.filter((a) => a.type === "delete-local")).toEqual([]);
    expect(suppressed).toEqual([[15, "over-threshold"]]);
  });

  test("the full reconcile path reads the same ledger", async () => {
    const files = Array.from({ length: 33 }, (_, i) => ({ id: `f${i}`, rel: `f${i}.txt`, folderId: null }));
    const fx = await syncedTree(files, []);
    const listing = { files: new Map([...fx.remoteFiles].slice(15)), folders: new Map() };
    localDeletionLedger.record("pair", 27);
    const actions = await reconcile(fx.pair, listing, fx.base);
    expect(actions.filter((a) => a.type === "delete-local")).toEqual([]);
  });
});

describe("a file moved on the server into an ignored path keeps its local copy", () => {
  /** draft.txt, synced, then renamed/moved on the server as given. */
  async function movedOnServer(name: string, folder: { id: string; name: string } | null, excludedPatterns: string[] = []) {
    const fx = await syncedTree([{ id: "f_draft", rel: "draft.txt", folderId: null }], []);
    const pair = { ...fx.pair, excludedPatterns };
    const files = new Map(fx.remoteFiles);
    const folders = new Map(fx.remoteFolders);
    if (folder) folders.set(folder.id, { id: folder.id, name: folder.name, parent_id: ROOT_ID } as RemoteFolderInfo);
    files.set("f_draft", { ...fx.remoteFiles.get("f_draft")!, name, folder_id: folder?.id ?? ROOT_ID, updated_at: 2 });
    return { fx, pair, listing: { files, folders } };
  }

  test("renamed to an Office lock-file name (built-in ignore): not deleted", async () => {
    const { fx, pair, listing } = await movedOnServer("~$draft.txt", null);
    const actions = await reconcile(pair, listing, fx.base);
    expect(actions.filter((a) => a.type === "delete-local")).toEqual([]);
    const pull = await reconcileRemoteOnly(pair, listing, fx.base);
    expect(pull.filter((a) => a.type === "delete-local")).toEqual([]);
  });

  test("moved under .git/: not deleted", async () => {
    const { fx, pair, listing } = await movedOnServer("draft.txt", { id: "fld_git", name: ".git" });
    const actions = await reconcile(pair, listing, fx.base);
    expect(actions.filter((a) => a.type === "delete-local")).toEqual([]);
    expect(await stat(join(pair.localPath, "draft.txt")).then(() => true)).toBe(true);
  });

  test("moved into a folder the pair excludes: not deleted", async () => {
    const { fx, pair, listing } = await movedOnServer("draft.txt", { id: "fld_secret", name: "secret" }, ["secret"]);
    const actions = await reconcile(pair, listing, fx.base);
    expect(actions.filter((a) => a.type === "delete-local")).toEqual([]);
    const pull = await reconcileRemoteOnly(pair, listing, fx.base);
    expect(pull.filter((a) => a.type === "delete-local")).toEqual([]);
  });
});

describe("a tracked file the walk left out is not deleted on the server", () => {
  test("replaced by a symlink: no delete-remote", async () => {
    const fx = await syncedTree([{ id: "f_a", rel: "a.txt", folderId: null }, { id: "f_b", rel: "b.txt", folderId: null }], []);
    const { symlink, unlink } = await import("fs/promises");
    await unlink(join(fx.pair.localPath, "a.txt"));
    await symlink(join(fx.pair.localPath, "b.txt"), join(fx.pair.localPath, "a.txt"));
    const actions = await reconcile(fx.pair, { files: fx.remoteFiles, folders: fx.remoteFolders }, fx.base);
    expect(actions.filter((a) => a.type === "delete-remote")).toEqual([]);
  });

  test("grown past the size limit (sparse): no delete-remote", async () => {
    const fx = await syncedTree([{ id: "f_a", rel: "a.txt", folderId: null }, { id: "f_b", rel: "b.txt", folderId: null }], []);
    const { truncate } = await import("fs/promises");
    await truncate(join(fx.pair.localPath, "a.txt"), 100 * 1024 * 1024 * 1024 + 1);
    const skipped: string[][] = [];
    const actions = await reconcile(fx.pair, { files: fx.remoteFiles, folders: fx.remoteFolders }, fx.base, undefined, (p) => skipped.push(p));
    expect(actions.filter((a) => a.type === "delete-remote")).toEqual([]);
    expect(skipped).toEqual([["a.txt"]]);
  });

  test("control: a tracked file really deleted locally still deletes on the server", async () => {
    const fx = await syncedTree([{ id: "f_a", rel: "a.txt", folderId: null }, { id: "f_b", rel: "b.txt", folderId: null }, { id: "f_c", rel: "c.txt", folderId: null }], []);
    await rm(join(fx.pair.localPath, "a.txt"));
    const actions = await reconcile(fx.pair, { files: fx.remoteFiles, folders: fx.remoteFolders }, fx.base);
    expect(actions.filter((a) => a.type === "delete-remote")).toHaveLength(1);
  });
});
