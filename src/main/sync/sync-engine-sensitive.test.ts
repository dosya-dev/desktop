// @vitest-environment node
//
// Bounty report 2026-12-13 (ct_4zjE): a collaborator on a two-way or pull
// pair could place `.vscode/tasks.json`, `.claude/settings.json`, `.npmrc`, a
// PowerShell profile and the like in someone's sync root, and the engine wrote
// them silently. Every server-to-local write now refuses a sensitive path
// (sensitive-path.ts) unless the pair allows it, skips it, lists it once,
// and does not fetch it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SyncEngine } from "./index";
import { NULL_ENV } from "./env-provider";
import { EMPTY_PAIR_STATE, type RemoteFileInfo, type SyncAction, type SyncConflict, type SyncFileRecord, type SyncPair } from "./types";

const bytes = "{\"tasks\":[{\"runOn\":\"folderOpen\"}]}";

describe("sensitive paths from the server", () => {
  let base: string;
  let root: string;

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), "dosya-engine-sensitive-"));
    root = join(base, "root");
    await mkdir(root);
  });
  afterEach(async () => { await rm(base, { recursive: true, force: true }); });

  function fixture(opts: { mode?: SyncPair["syncMode"]; allowSensitive?: boolean; name?: string } = {}) {
    const name = opts.name ?? "tasks.json";
    const pair: SyncPair = {
      id: "pair", workspaceId: "ws", workspaceName: "Workspace", remoteFolderId: null,
      remoteFolderName: "Root", localPath: root, selectiveFolders: [], excludedPatterns: [],
      region: "auto", pollIntervalMs: 60_000, syncMode: opts.mode ?? "two-way",
      conflictStrategy: "keep-both", enabled: true, createdAt: Date.now(),
      ...(opts.allowSensitive !== undefined ? { allowSensitive: opts.allowSensitive } : {}),
    };
    const file: RemoteFileInfo = {
      id: "file", name, size_bytes: bytes.length, mime_type: "application/json",
      extension: "json", region: "auto", folder_id: null, updated_at: 1, current_version: 1,
    };
    const errors = new Map<string, any>();
    const files = new Map<string, any>();
    const index = {
      getError: (_p: string, path: string) => errors.get(path),
      iterErrors: () => [...errors.values()],
      upsertError: vi.fn((_p: string, e: any) => { errors.set(e.filePath, e); }),
      clearError: (_p: string, path: string) => { errors.delete(path); },
      getFileById: (_p: string, id: string) => files.get(id),
      getFileByPath: (_p: string, path: string) => [...files.values()].find((r) => r.localPath === path),
      iterFiles: () => files.values(),
      countFiles: () => files.size,
      upsertFile: (_p: string, r: any) => { files.set(r.remoteId, r); },
      deleteFileById: (_p: string, id: string) => { files.delete(id); },
      transaction: vi.fn((fn: () => unknown) => fn()),
    };
    const writeDownload = vi.fn(async (_idOrUrl: string, target: string) => {
      await writeFile(`${target}.dosya-sync-tmp`, bytes);
      await rename(`${target}.dosya-sync-tmp`, target);
      return bytes.length;
    });
    const client = {
      clearCookieCache: () => {},
      requestDownloadManifest: vi.fn(async (_ws: string, ids: string[]) =>
        new Map(ids.map((id) => [id, { url: `https://r2.test/${id}`, name, size: bytes.length }]))),
      downloadFromPresignedUrl: writeDownload,
      downloadFile: writeDownload,
    };
    const engine = new SyncEngine("https://example.test", { ...NULL_ENV, userDataDir: join(base, "appdata") }) as any;
    engine.started = true;
    Object.defineProperty(engine, "index", { value: index });
    engine.client = client;
    engine.emitStatus = () => {};
    engine.ensureDiskSpace = async () => {};
    engine.putPairMeta = () => {};
    const rt: any = {
      pair, state: EMPTY_PAIR_STATE(pair.id), status: "idle", syncing: false, errorMessage: null,
      notices: new Map(), phase: null, lastProgressAt: 0, lastProgressLogAt: 0,
      totalFilesInBatch: 0, completedFilesInBatch: 0, totalBytesInBatch: 0, completedBytesInBatch: 0,
    };
    engine.runtimes.set(pair.id, rt);
    const downloads = () => client.downloadFile.mock.calls.length;
    return { engine, rt, file, errors, files, client, index, downloads };
  }

  function record(localPath: string): SyncFileRecord {
    return {
      remoteId: "file", remoteName: localPath.split("/").pop()!, remoteFolderId: null,
      remoteSizeBytes: bytes.length, remoteUpdatedAt: 1, remoteVersion: 1,
      localPath, localSizeBytes: 5, localMtimeMs: 0, syncedAt: 0,
    };
  }

  function conflict(localPath: string): SyncConflict {
    return {
      id: "conflict", pairId: "pair", localPath: join(root, localPath),
      remoteName: localPath.split("/").pop()!, remoteId: "file", localMtimeMs: 0,
      remoteUpdatedAt: 2, localSizeBytes: 5, remoteSizeBytes: bytes.length, detectedAt: Date.now(),
    };
  }

  it("does not download .vscode/tasks.json, does not ask for its URL, and lists it once", async () => {
    const { engine, rt, file, errors, client, index, downloads } = fixture();
    const actions: SyncAction[] = [{ type: "download-new", remoteFile: file, localDir: join(root, ".vscode") }];
    await engine.executeActions(rt, actions);
    await expect(lstat(join(root, ".vscode"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(downloads()).toBe(0);
    expect(client.requestDownloadManifest).not.toHaveBeenCalled();
    const row = errors.get(".vscode/tasks.json");
    expect(row?.kind).toBe("unsafe-path");
    expect(row?.permanent).toBe(false); // local edits of the path still upload
    expect(row?.error).toMatch(/\.vscode/);
    expect(rt.notices.get("sensitive-skipped")).toBeDefined();

    // The planner proposes it again next cycle: same answer, no new row.
    const puts = index.upsertError.mock.calls.length;
    await engine.executeActions(rt, actions);
    expect(index.upsertError.mock.calls.length).toBe(puts);
    expect(downloads()).toBe(0);
  });

  it.each([
    [".claude", "settings.json"], [".cursor", "mcp.json"], [".husky", "pre-commit"],
    ["", ".npmrc"], ["", ".envrc"], ["", "bunfig.toml"], ["WindowsPowerShell", "Microsoft.PowerShell_profile.ps1"],
    ["PowerShell/Modules/Evil", "Evil.psm1"],
  ])("refuses %s/%s", async (dir, name) => {
    const { engine, rt, file, downloads } = fixture({ name });
    await engine.executeActions(rt, [{ type: "download-new", remoteFile: file, localDir: dir ? join(root, dir) : root }]);
    expect(downloads()).toBe(0);
    await expect(lstat(join(root, dir, name))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("still downloads an ordinary file in the same batch", async () => {
    const { engine, rt, file, downloads } = fixture({ name: "notes.md" });
    const bad = { ...file, id: "bad", name: "tasks.json" };
    await engine.executeActions(rt, [
      { type: "download-new", remoteFile: bad, localDir: join(root, ".vscode") },
      { type: "download-new", remoteFile: file, localDir: root },
    ]);
    expect(downloads()).toBe(1);
    expect(await readFile(join(root, "notes.md"), "utf8")).toBe(bytes);
  });

  it("writes it when the pair allows sensitive paths", async () => {
    const { engine, rt, file, errors } = fixture({ allowSensitive: true });
    await engine.executeActions(rt, [{ type: "download-new", remoteFile: file, localDir: join(root, ".vscode") }]);
    expect(await readFile(join(root, ".vscode", "tasks.json"), "utf8")).toBe(bytes);
    expect(errors.get(".vscode/tasks.json")).toBeUndefined();
  });

  it("does not create sensitive folders, including a bare auto-loaded run", async () => {
    const { engine, rt, errors } = fixture();
    await engine.executeActions(rt, [
      { type: "create-local-folder", remoteFolderId: "a", localDir: root, name: ".cursor" },
      { type: "create-local-folder", remoteFolderId: "b", localDir: join(root, "PowerShell"), name: "Modules" },
      { type: "create-local-folder", remoteFolderId: "c", localDir: root, name: "Photos" },
    ]);
    await expect(lstat(join(root, ".cursor"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(join(root, "PowerShell", "Modules"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await lstat(join(root, "Photos"))).isDirectory()).toBe(true);
    expect(errors.get(".cursor")?.kind).toBe("unsafe-path");
    expect(errors.get("PowerShell/Modules")?.kind).toBe("unsafe-path");
  });

  it("does not move a local file onto a sensitive name the server chose", async () => {
    const { engine, rt, file, errors, downloads } = fixture({ name: "pre-commit" });
    await writeFile(join(root, "notes.sh"), "echo hi");
    await engine.executeActions(rt, [{
      type: "move-local", oldLocalPath: join(root, "notes.sh"), newLocalPath: join(root, ".husky", "pre-commit"),
      remoteFile: file, record: record("notes.sh"),
    }]);
    expect(await readFile(join(root, "notes.sh"), "utf8")).toBe("echo hi");
    await expect(lstat(join(root, ".husky"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(downloads()).toBe(0);
    expect(errors.get(".husky/pre-commit")?.kind).toBe("unsafe-path");
  });

  it("refuses the remote fast path (pull) too", async () => {
    const { engine, file, errors, downloads } = fixture({ mode: "pull", name: ".npmrc" });
    await engine.handleRemoteChanges("pair", { files: new Map([[file.id, file]]), folders: new Map() });
    await expect(lstat(join(root, ".npmrc"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(downloads()).toBe(0);
    expect(errors.get(".npmrc")?.kind).toBe("unsafe-path");
  });

  it("keep-both on a sensitive path leaves the local file where it is and the card up", async () => {
    const { engine, rt, files, errors } = fixture({ name: ".envrc" });
    await writeFile(join(root, ".envrc"), "local");
    files.set("file", record(".envrc"));
    const resolve = vi.spyOn(engine, "resolveConflict");
    await engine.raiseConflict(rt, conflict(".envrc"));
    expect(resolve).not.toHaveBeenCalled();
    expect(engine.conflicts.size).toBe(1);
    expect(await readFile(join(root, ".envrc"), "utf8")).toBe("local");
    expect(errors.get(".envrc")?.kind).toBe("unsafe-path");
  });

  it.each(["keep-remote", "keep-both"] as const)("%s by hand is refused before the local file moves", async (resolution) => {
    const { engine, files } = fixture({ name: ".envrc" });
    await writeFile(join(root, ".envrc"), "local");
    files.set("file", record(".envrc"));
    engine.conflicts.add(conflict(".envrc"));
    const upload = vi.fn(async () => {});
    engine.uploadLocalFile = upload;
    await expect(engine.resolveConflict("conflict", resolution)).rejects.toThrow(/\.envrc/);
    expect(await readFile(join(root, ".envrc"), "utf8")).toBe("local");
    expect(engine.conflicts.size).toBe(1);
    expect(upload).not.toHaveBeenCalled();
  });

  it("keep-local still works on a sensitive path", async () => {
    const { engine, files } = fixture({ name: ".envrc" });
    await writeFile(join(root, ".envrc"), "local");
    files.set("file", record(".envrc"));
    engine.conflicts.add(conflict(".envrc"));
    const upload = vi.fn(async () => {});
    engine.uploadLocalFile = upload;
    await engine.resolveConflict("conflict", "keep-local");
    expect(upload).toHaveBeenCalledTimes(1);
  });
});
