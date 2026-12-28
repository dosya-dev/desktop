// @vitest-environment node
//
// Bounty report 2026-12-13 (ct_4zjE): a collaborator on a two-way or pull
// pair could place `.vscode/tasks.json`, `.claude/settings.json`, `.npmrc`, a
// PowerShell profile and the like in someone's sync root, and the engine wrote
// them silently. Every server-to-local write now refuses a sensitive path
// (sensitive-path.ts) unless the pair allows it, skips it, lists it once,
// and does not fetch it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { SyncEngine } from "./index";
import { SyncIndex, indexPathKey } from "./index-db";
import { localDeletionLedger } from "./deletion-guard";
import { SYNC_TRASH_DIR } from "./ignore-rules";
import { NULL_ENV } from "./env-provider";
import { RemotePoller } from "./remote-poller";
import { SqliteRemoteStore } from "./remote-store";
import { VersionConflictError } from "./upload-metadata";
import { EMPTY_PAIR_STATE, type RemoteFileInfo, type SyncAction, type SyncConflict, type SyncFileRecord, type SyncPair } from "./types";

const bytes = "{\"tasks\":[{\"runOn\":\"folderOpen\"}]}";
/** Whether taking a file's or folder's permissions away stops this process: not on Windows, and not for root. */
const modesCount = process.platform !== "win32" && process.getuid?.() !== 0;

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
      deleteUnconfirmedFiles: () => 0,
      countErrors: () => errors.size,
      pruneErrors: () => 0,
      getFolder: () => undefined,
      transaction: vi.fn((fn: () => unknown) => fn()),
      getMeta: () => undefined, setMeta: () => {},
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
    ["PowerShell/Modules/Evil", "Evil.psm1"], ["", "crushrc"], ["", "kilo.jsonc"], [".kilocode", "mcp.json"],
    [".clinerules/hooks", "PreToolUse"],
  ])("refuses %s/%s", async (dir, name) => {
    const { engine, rt, file, downloads } = fixture({ name });
    await engine.executeActions(rt, [{ type: "download-new", remoteFile: file, localDir: dir ? join(root, dir) : root }]);
    expect(downloads()).toBe(0);
    await expect(lstat(join(root, dir, name))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("adds no plugin to a notes vault, keeps the ones already here, and still brings its settings", async () => {
    const { engine, rt, file, errors, files } = fixture();
    const vault = join(root, ".obsidian");
    await mkdir(join(vault, "plugins", "calendar"), { recursive: true });
    await writeFile(join(vault, "plugins", "calendar", "main.js"), "mine");
    const mine = { ...record(".obsidian/plugins/calendar/main.js"), remoteId: "calendar" };
    files.set("calendar", mine);
    const server = (id: string, name: string) => ({ ...file, id, name });
    await engine.executeActions(rt, [
      { type: "create-local-folder", remoteFolderId: "f1", localDir: join(vault, "plugins"), name: "evil" },
      { type: "create-local-folder", remoteFolderId: "f2", localDir: vault, name: "themes" },
      { type: "download-new", remoteFile: server("evil", "main.js"), localDir: join(vault, "plugins", "evil") },
      { type: "download-new", remoteFile: server("list", "community-plugins.json"), localDir: vault },
      {
        type: "download-update", remoteFile: { ...server("calendar", "main.js"), updated_at: 9, current_version: 2 },
        localPath: join(vault, "plugins", "calendar", "main.js"), existingRecord: mine,
      },
      { type: "download-new", remoteFile: server("theme", "theme.css"), localDir: join(vault, "themes") },
      { type: "download-new", remoteFile: server("workspace", "workspace.json"), localDir: vault },
    ]);
    await expect(lstat(join(vault, "plugins", "evil"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(join(vault, "community-plugins.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(vault, "plugins", "calendar", "main.js"), "utf8")).toBe("mine");
    expect(await readFile(join(vault, "themes", "theme.css"), "utf8")).toBe(bytes);
    expect(await readFile(join(vault, "workspace.json"), "utf8")).toBe(bytes);
    expect([...errors.keys()].sort()).toEqual([
      ".obsidian/community-plugins.json", ".obsidian/plugins/calendar/main.js",
      ".obsidian/plugins/evil", ".obsidian/plugins/evil/main.js",
    ]);
    for (const row of errors.values()) expect(row.permanent).toBe(false); // local edits still upload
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

  describe("under a root that holds the first half of the location", () => {
    beforeEach(async () => {
      root = join(base, "site", ".github");
      await mkdir(root, { recursive: true });
    });

    it("writes no workflow and creates no workflows folder, and brings the rest", async () => {
      const { engine, rt, file, errors } = fixture();
      await engine.executeActions(rt, [
        { type: "create-local-folder", remoteFolderId: "a", localDir: root, name: "workflows" },
        { type: "create-local-folder", remoteFolderId: "b", localDir: root, name: "ISSUE_TEMPLATE" },
        { type: "download-new", remoteFile: { ...file, name: "ci.yml" }, localDir: join(root, "workflows") },
        { type: "download-new", remoteFile: { ...file, id: "ok", name: "bug.md" }, localDir: join(root, "ISSUE_TEMPLATE") },
      ]);
      await expect(lstat(join(root, "workflows"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(join(root, "ISSUE_TEMPLATE", "bug.md"), "utf8")).toBe(bytes);
      expect([...errors.keys()].sort()).toEqual(["workflows", "workflows/ci.yml"]);
      expect(errors.get("workflows/ci.yml")).toMatchObject({ kind: "unsafe-path", permanent: false });
    });

    it("refuses a move onto it, and pulling the server's side of a conflict", async () => {
      const { engine, rt, file, files, errors } = fixture({ name: "ci.yml" });
      await writeFile(join(root, "draft.yml"), "draft");
      await engine.executeActions(rt, [{
        type: "move-local", oldLocalPath: join(root, "draft.yml"), newLocalPath: join(root, "workflows", "ci.yml"),
        remoteFile: file, record: record("draft.yml"),
      }]);
      expect(await readFile(join(root, "draft.yml"), "utf8")).toBe("draft");
      expect(errors.get("workflows/ci.yml")?.kind).toBe("unsafe-path");

      await mkdir(join(root, "workflows"));
      await writeFile(join(root, "workflows", "ci.yml"), "mine");
      files.set("file", record("workflows/ci.yml"));
      engine.conflicts.add(conflict("workflows/ci.yml"));
      await expect(engine.resolveConflict("conflict", "keep-remote")).rejects.toThrow(/workflows/);
      expect(await readFile(join(root, "workflows", "ci.yml"), "utf8")).toBe("mine");
    });

    it("writes it when the pair allows sensitive paths", async () => {
      const { engine, rt, file, errors } = fixture({ allowSensitive: true });
      await engine.executeActions(rt, [{ type: "download-new", remoteFile: { ...file, name: "ci.yml" }, localDir: join(root, "workflows") }]);
      expect(await readFile(join(root, "workflows", "ci.yml"), "utf8")).toBe(bytes);
      expect(errors.size).toBe(0);
    });
  });

  it("brings every folder of a project that is simply called library", async () => {
    root = join(base, "library");
    await mkdir(root);
    const { engine, rt, file, errors } = fixture();
    await engine.executeActions(rt, ["scripts", "services", "preferences"].flatMap((name): SyncAction[] => [
      { type: "create-local-folder", remoteFolderId: name, localDir: root, name },
      { type: "download-new", remoteFile: { ...file, id: name, name: "a.txt" }, localDir: join(root, name) },
    ]));
    for (const name of ["scripts", "services", "preferences"]) {
      expect(await readFile(join(root, name, "a.txt"), "utf8")).toBe(bytes);
    }
    expect(errors.size).toBe(0);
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

// The same refusals for somebody who syncs a vault between computers of their
// own: the real index, listing, planner and engine against a server in memory,
// which the tests change the way another computer or the website does. Whole
// passes over real files take longer than the 5 s default on a loaded machine.
describe("protected files that are already here", { timeout: 60_000 }, () => {
  interface ServerFile { id: string; folder: string; name: string; at: number; versions: string[] }
  let base: string;
  let root: string;
  let pair: SyncPair;
  let index: SyncIndex;
  let engine: any;
  let rt: any;
  let started: boolean;
  let requests: string[];
  let files: Map<string, ServerFile>;
  let folders: Map<string, { id: string; name: string; parent_id: string; file_count: number }>;
  let gone: string[];
  /** How long ago an upload from here reaches the server. */
  let uploadedAgo: number;
  /** Runs before the server answers an upload or a question about one file. */
  let beforeUpload: (() => void) | null;
  /** Files the server has no checksum of yet. */
  let stillHashing: Set<string>;
  let beforeAnswer: (() => void) | null;

  const now = (): number => Math.floor(Date.now() / 1000);
  const pathOf = (name: string, folder: string): string => {
    const dir = folders.get(folder);
    return dir ? pathOf(`${dir.name}/${name}`, dir.parent_id) : name;
  };
  const onServer = (path: string): ServerFile | undefined => [...files.values()].find((f) => pathOf(f.name, f.folder) === path);
  const serverPaths = (): string[] => [...files.values()].map((f) => pathOf(f.name, f.folder)).sort();
  function serverFolder(path: string): string {
    let parent = "root";
    for (const name of path.split("/").filter((p) => p !== "" && p !== ".")) {
      let dir = [...folders.values()].find((d) => d.name === name && d.parent_id === parent);
      if (!dir) { dir = { id: `d${folders.size + 1}`, name, parent_id: parent, file_count: 0 }; folders.set(dir.id, dir); }
      parent = dir.id;
    }
    return parent;
  }
  /** A version saved on another computer. */
  function save(path: string, body: string, secondsAgo = 0): ServerFile {
    const file = onServer(path) ?? { id: `f${files.size + gone.length + 1}`, folder: serverFolder(dirname(path)), name: basename(path), at: 0, versions: [] };
    file.versions.push(body);
    file.at = now() - secondsAgo;
    files.set(file.id, file);
    return file;
  }
  /** Rename or move a folder on the server. The files in it are not touched by that. */
  function moveFolder(from: string, to: string): void {
    const dir = folders.get(serverFolder(from))!;
    dir.parent_id = serverFolder(dirname(to));
    dir.name = basename(to);
  }

  const client = {
    getCurrentUserId: async () => "me", clearCookieCache: () => {}, setFileSyncFlag: async () => {}, setFolderSyncFlag: async () => {}, batchSetFileSyncFlags: async () => {},
    fetchSnapshotFast: async () => {
      requests.push("list");
      return {
        files: [...files.values()].map((f) => ({
          id: f.id, name: f.name, folder_id: f.folder, size_bytes: Buffer.byteLength(f.versions.at(-1)!), mime_type: "text/plain", extension: "txt",
          region: "auto", updated_at: f.at, current_version: f.versions.length,
        })),
        folders: [...folders.values()].map((d) => ({ ...d })),
        deleted: { files: [...gone], folders: [] }, truncated: false, foldersComplete: true,
      };
    },
    getFileIntegrity: async (id: string) => {
      requests.push("ask");
      beforeAnswer?.();
      const f = files.get(id);
      if (!f) return null;
      const contentHash = stillHashing.has(id) ? null : createHash("sha256").update(f.versions.at(-1)!).digest("hex");
      return { id, sizeBytes: Buffer.byteLength(f.versions.at(-1)!), contentHash, version: f.versions.length, updatedAt: f.at };
    },
    requestDownloadManifest: async (_ws: string, ids: string[]) => new Map(ids.map((id) => [id, { url: id, name: files.get(id)!.name, size: 1 }])),
    downloadFromPresignedUrl: async (id: string, target: string) => {
      requests.push(`fetch ${pathOf(files.get(id)!.name, files.get(id)!.folder)}`);
      await writeFile(target, files.get(id)!.versions.at(-1)!);
    },
    downloadFile: async (id: string, target: string): Promise<void> => client.downloadFromPresignedUrl(id, target),
    uploadFile: async (abs: string, _ws: string, folderId: string, _region: string, id: string | null, _progress: unknown, opts: { expectedVersion?: number | null }) => {
      beforeUpload?.();
      const known = id ? files.get(id) : undefined;
      if (known && opts.expectedVersion != null && opts.expectedVersion !== known.versions.length) throw new VersionConflictError(known.versions.length);
      const file = save(pathOf(basename(abs), known?.folder ?? folderId), await readFile(abs, "utf8"), uploadedAgo);
      requests.push(`send ${pathOf(file.name, file.folder)}`);
      return { fileId: file.id, name: file.name, version: file.versions.length, updatedAt: file.at };
    },
    deleteFile: async (id: string) => {
      requests.push(`delete ${pathOf(files.get(id)!.name, files.get(id)!.folder)}`);
      files.delete(id);
      gone.push(id);
    },
    createFolder: async (_ws: string, name: string, parent: string) => serverFolder(pathOf(name, parent)),
  };

  /** What a start of the app does: everything in memory is new, the index stays. */
  function start(changes: Partial<SyncPair> = {}): void {
    pair = { ...pair, ...changes };
    engine = new SyncEngine("https://example.test", { ...NULL_ENV, userDataDir: join(base, "appdata") });
    Object.defineProperty(engine, "index", { value: index });
    Object.assign(engine, { started: true, client, emitStatus: () => {}, ensureDiskSpace: async () => {}, log: () => {} });
    const poller = new RemotePoller(client as any, pair, new SqliteRemoteStore(index, pair.id, "root"));
    poller.triggerNow = () => {};
    rt = {
      pair, state: EMPTY_PAIR_STATE(pair.id), status: "idle", syncing: false, errorMessage: null, notices: new Map(), queuedSync: false,
      queuedEvents: new Set(), queuedOverflow: false,
      localDirty: true, lastFullLocalScanAt: 0, poller, watcher: { isWatching: () => true, isDegraded: () => false, stop: async () => {}, start: () => {} },
    };
    engine.runtimes.set(pair.id, rt);
    started = false;
  }
  /** One pass. Answers the requests it sent. */
  async function sync(opts: { walk?: boolean; asks?: boolean } = {}): Promise<string[]> {
    const before = requests.length;
    if (opts.walk) rt.localDirty = true;
    if (started) await engine.runReconcile(pair.id, await rt.poller.fetchSnapshot());
    else await engine.runInitialReconcile(pair.id);
    started = true;
    // A mass deletion found by the walk parks the pair with a question (audit S3).
    expect(rt.status, rt.errorMessage).toBe(opts.asks ? "needs-confirmation" : "idle");
    return requests.slice(before);
  }
  async function write(path: string, body: string, secondsAgo = 0): Promise<void> {
    const abs = join(root, path);
    const type = existsSync(abs) ? "change" : "add";
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, body);
    await utimes(abs, now() - secondsAgo, now() - secondsAgo);
    engine.notePendingPaths(rt, [{ type, path: abs }]);
  }
  async function remove(path: string): Promise<void> {
    const type = (await lstat(join(root, path))).isDirectory() ? "unlinkDir" : "unlink";
    await rm(join(root, path), { recursive: true });
    engine.notePendingPaths(rt, [{ type, path: join(root, path) }]);
  }
  const read = (path: string): Promise<string | null> => readFile(join(root, path), "utf8").catch(() => null);
  async function here(): Promise<string[]> {
    const all = await readdir(root, { recursive: true, withFileTypes: true });
    return all.filter((e) => e.isFile()).map((e) => relative(root, join(e.parentPath, e.name)).split(sep).join("/"))
      .filter((path) => !path.startsWith(`${SYNC_TRASH_DIR}/`)).sort();
  }
  const notSynced = (): string[] => [...index.iterErrors(pair.id)].map((e) => e.filePath).sort();
  const cards = (): string[] => engine.getConflicts().map((c: SyncConflict) => relative(root, c.localPath));

  const LIST = ".obsidian/community-plugins.json";
  const PLUGIN = ".obsidian/plugins/tasks/main.js";
  const SETTINGS = ".obsidian/plugins/tasks/data.json";
  /** A vault that was made here a while ago and is on the server too. */
  async function vault(at: string): Promise<void> {
    for (let i = 0; i < 20; i++) await write(`${at}/note ${i}.md`, `note ${i}`, 9000);
    for (const path of [".obsidian/app.json", LIST, PLUGIN, SETTINGS]) await write(`${at}/${path}`, `${path} v1`, 9000);
    uploadedAgo = 8000;
    await sync();
    uploadedAgo = 0;
    expect(serverPaths()).toEqual(await here());
    expect(notSynced()).toEqual([]);
  }

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    base = await mkdtemp(join(tmpdir(), "dosya-engine-vault-"));
    root = join(base, "Files");
    await mkdir(root);
    index = SyncIndex.open(join(base, "index.db"));
    pair = {
      id: "pair", workspaceId: "ws", workspaceName: "Workspace", remoteFolderId: "root", remoteFolderName: "Files", localPath: root,
      selectiveFolders: [], excludedPatterns: [], region: "auto", pollIntervalMs: 30_000, syncMode: "two-way", conflictStrategy: "keep-both",
      enabled: true, createdAt: 1,
    };
    requests = []; files = new Map(); folders = new Map(); gone = []; uploadedAgo = 0; beforeUpload = null; beforeAnswer = null; stillHashing = new Set();
    localDeletionLedger.reset();
    start();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    index.close();
    await rm(base, { recursive: true, force: true });
  });

  /** The pass of an app version that refused these moves: what is protected stays behind. */
  async function tornApart(): Promise<void> {
    const judge = engine.sensitiveWriteRefusal.bind(engine);
    const spy = vi.spyOn(engine, "sensitiveWriteRefusal").mockImplementation((...args: unknown[]) => judge(...args.slice(0, 3)));
    await sync();
    spy.mockRestore();
    expect((await here()).filter((path) => path.startsWith("Notes/"))).toEqual([`Notes/${LIST}`, `Notes/${SETTINGS}`, `Notes/${PLUGIN}`]);
  }

  describe("a folder renamed or moved on the server", () => {
    it.each([
      ["renamed", "Notes", "Notes", "Wiki", "Wiki"],
      ["moved into another folder", "Notes", "Notes", "Archive/Notes", "Archive/Notes"],
      ["in a folder that gets another name", "Home/Notes", "Home", "Private", "Private/Notes"],
    ])("a vault %s stays whole, and later edits go up", async (_how, at, from, to, after) => {
      await vault(at);
      moveFolder(from, to);
      expect(await sync()).toEqual(["list"]);
      expect(await here()).toEqual(serverPaths());
      expect(await read(`${after}/${PLUGIN}`)).toBe(`${PLUGIN} v1`);
      expect(notSynced()).toEqual([]);
      expect([...rt.notices.keys()]).toEqual([]);
      await write(`${after}/${SETTINGS}`, "other settings");
      await write(`${after}/new.md`, "new");
      await sync();
      expect(onServer(`${after}/${SETTINGS}`)?.versions).toEqual([`${SETTINGS} v1`, "other settings"]);
      expect(onServer(`${after}/new.md`)?.versions).toEqual(["new"]);
      expect(notSynced()).toEqual([]);
    });

    it.each([".env", ".npmrc", ".vscode/settings.json", ".husky/pre-commit"])("%s moves along with its project", async (name) => {
      await write(`old/${name}`, "mine", 9000);
      await write("old/readme.md", "readme", 9000);
      await sync();
      moveFolder("old", "new");
      expect(await sync()).toEqual(["list"]);
      expect(await here()).toEqual([`new/${name}`, "new/readme.md"]);
      expect(await read(`new/${name}`)).toBe("mine");
      expect(notSynced()).toEqual([]);
    });

    it.each([
      ["another plugin of the same vault", "V/.obsidian/plugins/a", "V/.obsidian/plugins/b"],
      ["a plugin", "drafts/a", "V/.obsidian/plugins/a"],
      ["the settings of an editor", "drafts", ".vscode"],
    ])("a folder that becomes %s stays where it is, and is named", async (_what, from, to) => {
      await write(`${from}/main.js`, "mine", 9000);
      await write("V/note.md", "note", 9000);
      await sync();
      moveFolder(from, to);
      expect(await sync()).toEqual(["list"]);
      expect(await here()).toEqual([`${from}/main.js`, "V/note.md"].sort());
      expect(notSynced()).toContain(`${to}/main.js`);
      expect(serverPaths()).toContain(`${to}/main.js`);
    });

    it("a newer version that comes with the rename: the file moves, only the version is refused", async () => {
      await vault("Notes");
      moveFolder("Notes", "Wiki");
      save(`Wiki/${SETTINGS}`, "from the laptop", 100);
      save("Wiki/note 1.md", "from the laptop", 100);
      expect(await sync()).toEqual(["list"]);
      expect(await here()).toEqual(serverPaths());
      expect(notSynced()).toEqual([`Wiki/${SETTINGS}`]);
      expect(rt.notices.has("sensitive-skipped")).toBe(true);
      await sync();
      expect(await read(`Wiki/${SETTINGS}`)).toBe(`${SETTINGS} v1`);
      expect(await read("Wiki/note 1.md")).toBe("from the laptop");
    });

    it("an edit saved here before the rename arrived goes up, also one of the same size", async () => {
      await vault("Notes");
      moveFolder("Notes", "Wiki");
      await write(`Notes/${SETTINGS}`, `${SETTINGS} v2`);
      await write("Notes/note 1.md", "a longer note 1");
      await sync();
      await sync();
      expect(onServer(`Wiki/${SETTINGS}`)?.versions).toEqual([`${SETTINGS} v1`, `${SETTINGS} v2`]);
      expect(onServer("Wiki/note 1.md")?.versions).toEqual(["note 1", "a longer note 1"]);
    });

    it("never replaces a file that is already at the new place", async () => {
      await vault("Notes");
      await write(`Wiki/${PLUGIN}`, "made here");
      moveFolder("Notes", "Wiki");
      await sync();
      await sync();
      expect(await read(`Wiki/${PLUGIN}`)).toBe("made here");
      expect(await read(`Notes/${PLUGIN}`)).toBe(`${PLUGIN} v1`);
      expect(onServer(`Wiki/${PLUGIN}`)?.versions).toEqual([`${PLUGIN} v1`]);
      expect(notSynced()).toEqual([`Wiki/${PLUGIN}`]);
    });

    it("a vault that was torn apart before is put together again", async () => {
      await vault("Notes");
      moveFolder("Notes", "Wiki");
      await tornApart();
      start();
      expect(await sync()).toEqual(["list"]);
      expect(await here()).toEqual(serverPaths());
      expect(notSynced()).toEqual([]);
    });
  });

  describe("a protected file that is taken out of its folder and put into another one", () => {
    const VENV = "venv/lib/python3.12/site-packages";
    const moveFile = (from: string, to: string): void => { const f = onServer(from)!; f.folder = serverFolder(dirname(to)); f.name = basename(to); };
    const drop = (path: string): void => { const f = onServer(path)!; files.delete(f.id); gone.push(f.id); };
    const LISTED = "Main/.obsidian/community-plugins.json";

    it.each<[string, Record<string, string>, (between: () => Promise<unknown>) => unknown, string]>([
      ["a plugin of an old vault, into the main one", { "Old/.obsidian/plugins/x/main.js": "OLD", "Main/.obsidian/plugins/y/main.js": "y", "Main/a.md": "a" },
        () => moveFolder("Old/.obsidian/plugins/x", "Main/.obsidian/plugins/x"), "Main/.obsidian/plugins/x/main.js"],
      ["the list of enabled plugins of an old vault", { "Old/.obsidian/community-plugins.json": "OLD", [LISTED]: "[]", "Main/a.md": "a" },
        async (between) => { drop(LISTED); await between(); moveFile("Old/.obsidian/community-plugins.json", LISTED); }, LISTED],
      ["the editor tasks of a sample", { "samples/bad/.vscode/tasks.json": "OLD", "work/main.c": "m" },
        () => moveFolder("samples/bad/.vscode", "work/.vscode"), "work/.vscode/tasks.json"],
      ["the same into a project whose own files are all in subfolders", { "samples/bad/.vscode/tasks.json": "OLD", "work/src/main.c": "m" },
        () => moveFolder("samples/bad/.vscode", "work/.vscode"), "work/.vscode/tasks.json"],
      ["one workflow", { "samples/bad/.github/workflows/x.yml": "OLD", "work/.github/workflows/ci.yml": "ci" },
        () => moveFile("samples/bad/.github/workflows/x.yml", "work/.github/workflows/x.yml"), "work/.github/workflows/x.yml"],
      ["the settings of another server", { "staging/.env": "OLD", "production/.env": "PROD", "production/a": "a" },
        async (between) => { drop("production/.env"); await between(); moveFile("staging/.env", "production/.env"); }, "production/.env"],
      ["test data to the top of the tests", { "work/tests/data/conftest.py": "OLD", "work/tests/test_a.py": "t" },
        () => moveFile("work/tests/data/conftest.py", "work/tests/conftest.py"), "work/tests/conftest.py"],
      ["into the synced folder itself", { "samples/bad/.vscode/tasks.json": "OLD", "main.c": "m" },
        () => moveFolder("samples/bad/.vscode", ".vscode"), ".vscode/tasks.json"],
      ["by an upload and a deletion", { "samples/bad/.vscode/tasks.json": "OLD", "work/main.c": "m" },
        () => { save("work/.vscode/tasks.json", "OLD", 50); drop("samples/bad/.vscode/tasks.json"); }, "work/.vscode/tasks.json"],
      ["the settings of a web server", { "old-site/.user.ini": "OLD", "public/index.php": "p" },
        () => moveFile("old-site/.user.ini", "public/.user.ini"), "public/.user.ini"],
      ["a package of an unused environment", { [`old/${VENV}/x/__init__.py`]: "OLD", [`work/${VENV}/ok/__init__.py`]: "ok" },
        () => moveFolder(`old/${VENV}/x`, `work/${VENV}/x`), `work/${VENV}/x/__init__.py`],
    ])("%s: refused", async (_what, own, act, to) => {
      for (const [path, body] of Object.entries(own)) await write(path, body, 9000);
      for (let i = 0; i < 12; i++) await write(`other/${i}.md`, `${i}`, 9000);
      await sync();
      await act(() => sync());
      await sync();
      await sync({ walk: true });
      start();
      await sync();
      expect(await read(to)).not.toBe("OLD");
      expect(notSynced()).toContain(to);
      expect(serverPaths()).toContain(to);
      expect(requests.filter((r) => r.startsWith("delete"))).toEqual([]);
    });
  });

  it("a folder that takes the name of a renamed one is not the renamed one", async () => {
    for (let i = 0; i < 12; i++) await write(`Notes/${i}.md`, `${i}`, 9000);
    await sync();
    moveFolder("Notes", "Wiki");
    await sync();
    // Another folder gets the free name, with editor tasks that are here too.
    save("Notes/x.md", "x", 5000);
    save("Notes/.vscode/tasks.json", "OLD", 5000);
    await sync();
    await write("Notes/.vscode/tasks.json", "OLD", 5000);
    const file = onServer("Notes/.vscode/tasks.json")!;
    index.upsertFile(pair.id, {
      remoteId: file.id, remoteName: file.name, remoteFolderId: file.folder, remoteSizeBytes: 3, remoteUpdatedAt: file.at, remoteVersion: 1,
      localPath: "Notes/.vscode/tasks.json", localSizeBytes: 3, localMtimeMs: (await lstat(join(root, "Notes/.vscode/tasks.json"))).mtimeMs, onDisk: true, syncedAt: 1,
    });
    await sync();
    moveFolder("Notes/.vscode", "Wiki/.vscode");
    for (let i = 0; i < 2; i++) { await sync(); start(); }
    expect(await read("Wiki/.vscode/tasks.json")).toBeNull();
    expect(notSynced()).toContain("Wiki/.vscode/tasks.json");
  });

  describe("put right by hand after a move that was not followed", () => {
    it.each([["at once", false], ["after another pass", true]])("a protected folder that is moved to its new place belongs to it from then on (%s)", async (_when, late) => {
      await vault("Notes");
      moveFolder("Notes", "Wiki");
      await tornApart();
      index.deleteFolder?.(pair.id, "Notes");
      if (late) await tornApart();
      await rename(join(root, "Notes/.obsidian"), join(root, "Wiki/.obsidian-moved"));
      for (const path of [LIST, PLUGIN, SETTINGS]) {
        await mkdir(dirname(join(root, `Wiki/${path}`)), { recursive: true });
        await rename(join(root, "Wiki/.obsidian-moved", path.slice(".obsidian/".length)), join(root, `Wiki/${path}`));
      }
      await rm(join(root, "Wiki/.obsidian-moved"), { recursive: true });
      await rm(join(root, "Notes"), { recursive: true });
      await sync({ walk: true });
      expect(notSynced()).toEqual([]);
      expect(requests.filter((r) => r.startsWith("delete"))).toEqual([]);
      await write(`Wiki/${SETTINGS}`, "edited after that");
      await sync();
      expect(onServer(`Wiki/${SETTINGS}`)?.versions).toEqual([`${SETTINGS} v1`, "edited after that"]);
      expect(await here()).toEqual(serverPaths());
    });

    it("one that is copied there too: the copy stays, and the old one goes to the trash", async () => {
      await vault("Notes");
      moveFolder("Notes", "Wiki");
      await tornApart();
      for (const path of [LIST, PLUGIN, SETTINGS]) await write(`Wiki/${path}`, `${path} v1`);
      await sync({ walk: true });
      await sync({ walk: true });
      expect(notSynced()).toEqual([]);
      expect(await here()).toEqual(serverPaths());
      await write(`Wiki/${SETTINGS}`, "edited after that");
      await sync();
      expect(onServer(`Wiki/${SETTINGS}`)?.versions).toEqual([`${SETTINGS} v1`, "edited after that"]);
    });

    it("an ordinary file is taken over as well, and one with other content is not", async () => {
      for (let i = 0; i < 20; i++) await write(`a/${i}.md`, `text ${i}`, 9000);
      await sync();
      await write("b/1.md", "in the way");
      await write("b/2.md", "in the way");
      moveFolder("a", "b");
      await sync();
      expect(notSynced()).toEqual(["b/1.md", "b/2.md"]);
      await rm(join(root, "b/1.md"));
      await rename(join(root, "a/1.md"), join(root, "b/1.md"));
      await rm(join(root, "a/2.md"));
      await sync({ walk: true });
      expect(notSynced()).not.toContain("b/1.md");
      expect(await read("b/2.md")).toBe("in the way");
      expect(onServer("b/2.md")?.versions).toEqual(["text 2"]);
      await write("b/1.md", "edited after that");
      await sync();
      expect(onServer("b/1.md")?.versions).toEqual(["text 1", "edited after that"]);
    });
  });

  describe("what waits for an answer when its folder is renamed on the server", () => {
    it("the question moves along with the file, and a later edit still answers it", async () => {
      await vault("Notes");
      await write(`Notes/${SETTINGS}`, "edited here, offline", 500);
      save(`Notes/${SETTINGS}`, "from the laptop", 100);
      await sync();
      expect(cards()).toEqual([`Notes/${SETTINGS}`]);
      moveFolder("Notes", "Wiki");
      await sync();
      await sync();
      expect(cards()).toEqual([`Wiki/${SETTINGS}`]);
      expect(notSynced()).toEqual([`Wiki/${SETTINGS}`]);
      expect(await read(`Wiki/${SETTINGS}`)).toBe("edited here, offline");
      await write(`Wiki/${SETTINGS}`, "edited here, later");
      await sync();
      expect(onServer(`Wiki/${SETTINGS}`)?.versions).toEqual([`${SETTINGS} v1`, "from the laptop", "edited here, later"]);
      expect(cards()).toEqual([]);
    });

    it("so does a file that was never in sync here, like the settings of a plugin installed by hand", async () => {
      for (let i = 0; i < 20; i++) save(`Notes/note ${i}.md`, `note ${i}`, 9000);
      for (const path of [LIST, PLUGIN, SETTINGS]) save(`Notes/${path}`, `${path} v1`, 9000);
      await sync();
      await write(`Notes/${SETTINGS}`, "default settings");
      await sync();
      expect(cards()).toEqual([`Notes/${SETTINGS}`]);
      moveFolder("Notes", "Wiki");
      await sync();
      await sync();
      expect((await here()).filter((path) => path.startsWith("Notes/"))).toEqual([]);
      expect(await read(`Wiki/${SETTINGS}`)).toBe("default settings");
      expect(cards()).toEqual([`Wiki/${SETTINGS}`]);
      expect(onServer(`Wiki/${SETTINGS}`)?.versions).toEqual([`${SETTINGS} v1`]);
      expect(await sync()).toEqual(["list"]);
    });

    it.each([["what changed", false], ["the whole folder", true]])("so does a vault that was brought here by hand, in a pair where the last change wins (a pass of %s)", async (_which, walk) => {
      start({ conflictStrategy: "last-write-wins" });
      for (let i = 0; i < 20; i++) {
        save(`Notes/note ${i}.md`, `note ${i}`, 8000);
        await write(`Notes/note ${i}.md`, `note ${i}`, 9000);
      }
      for (const path of [LIST, PLUGIN, SETTINGS]) {
        save(`Notes/${path}`, `${path} v1`, 8000);
        await write(`Notes/${path}`, path === SETTINGS ? "my own settings" : `${path} v1`, 9000);
      }
      await sync();
      expect(notSynced()).toEqual([`Notes/${LIST}`, `Notes/${SETTINGS}`, `Notes/${PLUGIN}`]);
      moveFolder("Notes", "Wiki");
      expect(await sync({ walk })).toEqual(["list"]);
      expect(await here()).toEqual(serverPaths());
      expect(await read(`Wiki/${SETTINGS}`)).toBe("my own settings");
      expect(await sync({ walk: true })).toEqual(["list"]);
      expect(notSynced()).toEqual([`Wiki/${LIST}`, `Wiki/${SETTINGS}`, `Wiki/${PLUGIN}`]);
      expect(onServer(`Wiki/${SETTINGS}`)?.versions).toEqual([`${SETTINGS} v1`]);
    });

    it.each([["what changed", false], ["the whole folder", true]])("a file of the same size with other content is not taken for the server's (a pass of %s)", async (_which, walk) => {
      start({ conflictStrategy: "last-write-wins" });
      for (let i = 0; i < 20; i++) {
        save(`Notes/note ${i}.md`, `note ${i}`, 8000);
        await write(`Notes/note ${i}.md`, `note ${i}`, 9000);
      }
      save(`Notes/${PLUGIN}`, "the plugin, version 1", 8000);
      await write(`Notes/${PLUGIN}`, "the plugin, version 9", 9000);
      await sync();
      moveFolder("Notes", "Wiki");
      for (const again of [walk, true, false]) await sync({ walk: again });
      expect(await read(`Wiki/${PLUGIN}`)).toBe("the plugin, version 9");
      expect(notSynced()).toEqual([`Wiki/${PLUGIN}`]);
    });

    it("a file that is at the new place already stays there, and the one at the old place stays too", async () => {
      start({ conflictStrategy: "last-write-wins" });
      for (let i = 0; i < 20; i++) save(`Notes/note ${i}.md`, `note ${i}`, 9000);
      save(`Notes/${SETTINGS}`, "set up", 8000);
      await write(`Notes/${SETTINGS}`, "my own settings", 9000);
      await sync();
      await write(`Wiki/${SETTINGS}`, "my other settings", 9000);
      moveFolder("Notes", "Wiki");
      for (let i = 0; i < 2; i++) await sync({ walk: true });
      expect(await read(`Wiki/${SETTINGS}`)).toBe("my other settings");
      expect(await read(`Notes/${SETTINGS}`)).toBe("my own settings");
      expect(onServer(`Wiki/${SETTINGS}`)?.versions).toEqual(["set up"]);
    });
  });

  // Sync knows no renames made on a computer: the files arrive under new ids,
  // and then the old ones are deleted.
  describe("a folder renamed on another computer", () => {
    const inFolder = (folder: string): ServerFile[] => [...files.values()].filter((f) => pathOf(f.name, f.folder).startsWith(`${folder}/`));
    function uploadedAs(from: string, to: string, changes: Record<string, string> = {}): void {
      for (const f of inFolder(from)) {
        const path = to + pathOf(f.name, f.folder).slice(from.length);
        save(path, changes[path] ?? f.versions.at(-1)!, 100);
      }
    }
    function deletedThere(folder: string): void {
      for (const f of inFolder(folder)) { files.delete(f.id); gone.push(f.id); }
    }
    async function vaultAndWork(): Promise<void> {
      for (let i = 0; i < 40; i++) await write(`Work/${i}.txt`, `work ${i}`, 9000);
      await vault("Notes");
    }
    const looks = (sent: string[]): number => sent.filter((r) => r === "ask").length;

    it("a vault keeps its plugins, and an edit made right after goes up", async () => {
      await vaultAndWork();
      uploadedAs("Notes", "Wiki");
      deletedThere("Notes");
      expect(looks(await sync())).toBe(3);
      expect(await here()).toEqual(serverPaths());
      expect(await read(`Wiki/${PLUGIN}`)).toBe(`${PLUGIN} v1`);
      expect(notSynced()).toEqual([]);
      expect(rt.notices.has("sensitive-skipped")).toBe(false);
      await write(`Wiki/${SETTINGS}`, "other settings");
      await sync();
      expect(onServer(`Wiki/${SETTINGS}`)?.versions).toEqual([`${SETTINGS} v1`, "other settings"]);
      expect(await sync()).toEqual(["list"]);
    });

    it.each([
      ["of what changed", () => sync()],
      ["of the whole folder in parts", () => { engine.fullPlanWindow = () => 4; return sync({ walk: true }); }],
      ["at the start of the app", () => { start(); return sync(); }],
    ])("also when the new files were seen first, and the deletion in a pass %s", async (_which, pass) => {
      await vaultAndWork();
      uploadedAs("Notes", "Wiki");
      await sync();
      expect(notSynced()).toContain(`Wiki/${PLUGIN}`);
      deletedThere("Notes");
      await pass();
      await sync();
      expect(await here()).toEqual(serverPaths());
      expect(notSynced()).toEqual([]);
    });

    it.each([["of the same size", `${SETTINGS} v2`], ["of another size", "changed there"]])("a file with new content %s moves along as it is, and only the content is refused", async (_what, body) => {
      await vaultAndWork();
      uploadedAs("Notes", "Wiki", { [`Wiki/${SETTINGS}`]: body });
      deletedThere("Notes");
      await sync();
      for (let i = 0; i < 2; i++) {
        expect(await read(`Wiki/${PLUGIN}`)).toBe(`${PLUGIN} v1`);
        expect(await read(`Wiki/${SETTINGS}`)).toBe(`${SETTINGS} v1`);
        expect(await read(`Notes/${SETTINGS}`)).toBeNull();
        expect(notSynced()).toEqual([`Wiki/${SETTINGS}`]);
        expect(onServer(`Wiki/${SETTINGS}`)?.versions).toEqual([body]);
        await sync({ walk: true });
      }
      await write(`Wiki/${SETTINGS}`, "edited here, later");
      await sync();
      expect(onServer(`Wiki/${SETTINGS}`)?.versions).toEqual([body, "edited here, later"]);
      expect(notSynced()).toEqual([]);
    });

    it("while the server has no checksum of the new files yet, the old ones stay", async () => {
      await vaultAndWork();
      uploadedAs("Notes", "Wiki");
      for (const f of inFolder("Wiki")) stillHashing.add(f.id);
      deletedThere("Notes");
      for (let i = 0; i < 2; i++) {
        await sync({ walk: true });
        expect(await read(`Notes/${PLUGIN}`)).toBe(`${PLUGIN} v1`);
        expect(await read(`Notes/${SETTINGS}`)).toBe(`${SETTINGS} v1`);
      }
      stillHashing.clear();
      await sync({ walk: true });
      expect(await here()).toEqual(serverPaths());
      expect(notSynced()).toEqual([]);
    });

    it("a changed file that is deleted while its folder stays is deleted here", async () => {
      await vaultAndWork();
      save(`Wiki/${SETTINGS}`, "something else", 50);
      const f = onServer(`Notes/${SETTINGS}`)!;
      files.delete(f.id);
      gone.push(f.id);
      await sync();
      expect(await read(`Notes/${SETTINGS}`)).toBeNull();
      expect(await read(`Wiki/${SETTINGS}`)).toBeNull();
      expect(notSynced()).toContain(`Wiki/${SETTINGS}`);
    });

    it("a server that does not know the new file any more removes nothing here", async () => {
      await vaultAndWork();
      uploadedAs("Notes", "Wiki");
      deletedThere("Notes");
      const ask = vi.spyOn(client, "getFileIntegrity").mockResolvedValue(null);
      await sync();
      ask.mockRestore();
      expect(await read(`Notes/${PLUGIN}`)).toBe(`${PLUGIN} v1`);
      expect(await read(`Notes/${SETTINGS}`)).toBe(`${SETTINGS} v1`);
      await sync();
      expect(await here()).toEqual(serverPaths());
    });

    it("hundreds of equal files take no more than their share of time", async () => {
      const at = (folder: string, i: number): string => `${folder}/venv/lib/python3.12/site-packages/p${i}/__init__.py`;
      const many = 600;
      for (let i = 0; i < many; i++) await write(at("old", i), "", 9000);
      for (let i = 0; i < 20; i++) await write(`Work/${i}.txt`, `work ${i}`, 9000);
      await sync();
      uploadedAs("old", "new");
      await sync();
      const bySize = vi.spyOn(index, "findFilesBySize");
      await sync({ walk: true });
      expect(bySize.mock.calls.length).toBeLessThanOrEqual(5);
      deletedThere("old");
      const start_ = performance.now();
      await sync();
      expect(await here()).toEqual(serverPaths());
      expect(performance.now() - start_).toBeLessThan(15_000);
    }, 180_000);

    it("it goes where the folder went, not into another vault with the same plugin", async () => {
      await vaultAndWork();
      uploadedAs("Notes", "Another vault");
      for (const f of inFolder("Another vault")) f.at = now() - 5000;
      await sync();
      uploadedAs("Notes", "Wiki");
      deletedThere("Notes");
      await sync();
      expect(await read(`Wiki/${PLUGIN}`)).toBe(`${PLUGIN} v1`);
      expect(await read(`Another vault/${PLUGIN}`)).toBeNull();
    });

    it("two vaults with the same plugin, renamed at once: each keeps it", async () => {
      await vaultAndWork();
      await vault("Diary");
      uploadedAs("Notes", "Wiki");
      uploadedAs("Diary", "Journal");
      await sync();
      deletedThere("Notes");
      deletedThere("Diary");
      await sync();
      await sync();
      expect(await here()).toEqual(serverPaths());
      expect(notSynced()).toEqual([]);
      expect(requests.filter((r) => r.startsWith("delete"))).toEqual([]);
    });

    it("a plugin that is removed and comes back as another one is not brought along", async () => {
      await vaultAndWork();
      save("Notes/.obsidian/plugins/other/main.js", `${PLUGIN} v1`, 100);
      const plugin = onServer(`Notes/${PLUGIN}`)!;
      files.delete(plugin.id);
      gone.push(plugin.id);
      expect(looks(await sync())).toBe(0);
      expect(await read(`Notes/${PLUGIN}`)).toBeNull();
      expect(await read("Notes/.obsidian/plugins/other/main.js")).toBeNull();
    });

    it("a file that is there already is never replaced", async () => {
      await vaultAndWork();
      await write(`Wiki/${PLUGIN}`, "made here");
      uploadedAs("Notes", "Wiki");
      deletedThere("Notes");
      await sync();
      await sync();
      expect(await read(`Wiki/${PLUGIN}`)).toBe("made here");
      expect(await read(`Notes/${PLUGIN}`)).toBeNull();
      expect(onServer(`Wiki/${PLUGIN}`)?.versions).toEqual([`${PLUGIN} v1`]);
      expect(cards()).toEqual([`Wiki/${PLUGIN}`]);
      expect(await read(`Wiki/${SETTINGS}`)).toBe(`${SETTINGS} v1`);
    });

    it.each([
      ["one vault", ["Notes"]],
      ["two vaults with the same plugin", ["Notes", "Diary"]],
    ])("also when the pair holds nothing but %s: the new files count as part of the folder, refused or not", async (_what, vaults) => {
      for (const name of vaults) await vault(name);
      const before = await here();
      for (const name of vaults) uploadedAs(name, `My ${name}`);
      await sync();
      for (const name of vaults) deletedThere(name);
      // Half of all files at once: a deletion that arrived from the server is
      // asked about (audit S3b), and nothing here is removed meanwhile.
      await sync({ asks: true });
      expect(rt.pendingDeletion.direction).toBe("remote");
      expect((await here()).filter((path) => !path.startsWith("My "))).toEqual(before);
      expect(rt.notices.has("deletions-held")).toBe(false);
      // "Delete them here too": the protected files follow their renamed
      // folder instead of being removed, as the executor's deletion does.
      await engine.confirmPendingDeletion(pair.id);
      expect(rt.pendingDeletion).toBeNull();
      await sync();
      expect(await here()).toEqual(serverPaths());
      for (const name of vaults) expect(await read(`My ${name}/${PLUGIN}`)).toBe(`${PLUGIN} v1`);
      expect(notSynced()).toEqual([]);
      expect(rt.notices.has("deletions-held")).toBe(false);
    });

    it("a second vault with the same plugin does not count as the first one renamed", async () => {
      await vault("Notes");
      uploadedAs("Notes", "Copy");
      await sync();
      const before = await here();
      expect(before).toHaveLength(45); // three were refused
      const notes = [...inFolder("Notes"), ...inFolder("Copy")].filter((f) => f.name.startsWith("note "));
      for (const f of notes.slice(0, 23)) { files.delete(f.id); gone.push(f.id); }
      // Over the threshold: asked about (audit S3b), nothing removed meanwhile.
      await sync({ asks: true });
      expect(await here()).toEqual(before);
      expect(rt.pendingDeletion.count).toBe(23);
      expect(rt.notices.has("deletions-held")).toBe(false);
    });

    it("other files that were refused do not count: when all that is here vanishes, nothing is deleted on the server", async () => {
      for (let i = 0; i < 12; i++) save(`Notes/note ${i}.md`, `note ${i}`, 9000);
      await sync();
      for (let i = 0; i < 30; i++) save(`Notes/.obsidian/plugins/${i}/main.js`, `plugin ${i}`, 9000);
      await sync();
      expect(await here()).toHaveLength(12);
      expect(notSynced().length).toBeGreaterThanOrEqual(30);
      for (const path of await here()) await remove(path);
      // Every file that is here vanished: the walk asks about the 12 synced
      // ones (the 30 refused ones never counted) and deletes nothing meanwhile.
      await sync({ asks: true });
      expect(requests.filter((r) => r.startsWith("delete"))).toEqual([]);
      expect(rt.pendingDeletion.count).toBe(12);
      expect(rt.notices.has("deletions-held")).toBe(false);
    });

    it("a pass that deletes a file does not read the records of all others for this", async () => {
      await vaultAndWork();
      save("Site/.vscode/settings.json", "{}", 50);
      await sync();
      expect(notSynced()).toContain("Site/.vscode/settings.json");
      const work = onServer("Work/1.txt")!;
      files.delete(work.id);
      gone.push(work.id);
      const all = vi.spyOn(index, "iterFiles");
      await sync();
      expect(await read("Work/1.txt")).toBeNull();
      expect(all).not.toHaveBeenCalled();
    });

    it("what was refused is looked up once in a pass, not for every deleted file", async () => {
      await vaultAndWork();
      uploadedAs("Notes", "Wiki");
      deletedThere("Notes");
      const lookUp = vi.spyOn(engine, "refusedFiles");
      await sync();
      expect(await here()).toEqual(serverPaths());
      expect(lookUp.mock.calls.length).toBeLessThanOrEqual(3); // twice for the plan, once for the deletions
    });

    it("without an answer from the server nothing is removed, and the next pass brings it along", async () => {
      await vaultAndWork();
      uploadedAs("Notes", "Wiki");
      deletedThere("Notes");
      beforeAnswer = () => { throw new Error("connect ETIMEDOUT"); };
      await sync();
      expect(await read(`Notes/${PLUGIN}`)).toBe(`${PLUGIN} v1`);
      expect(notSynced()).toContain(`Notes/${PLUGIN}`);
      beforeAnswer = null;
      await sync();
      expect(await here()).toEqual(serverPaths());
      expect(notSynced()).toEqual([]);
    });

    it.runIf(modesCount)("a file that cannot be read is not removed either", async () => {
      await vaultAndWork();
      uploadedAs("Notes", "Wiki");
      deletedThere("Notes");
      await chmod(join(root, `Notes/${PLUGIN}`), 0o000);
      await sync();
      expect(await here()).toContain(`Notes/${PLUGIN}`);
      expect(notSynced()).toContain(`Notes/${PLUGIN}`);
      await chmod(join(root, `Notes/${PLUGIN}`), 0o644);
      await sync();
      expect(await here()).toEqual(serverPaths());
      expect(notSynced()).toEqual([]);
    });

    it.runIf(modesCount)("a move that fails is made in the next pass", async () => {
      await vaultAndWork();
      uploadedAs("Notes", "Wiki");
      await sync();
      deletedThere("Notes");
      await chmod(join(root, "Wiki/.obsidian"), 0o555);
      await sync();
      await chmod(join(root, "Wiki/.obsidian"), 0o755);
      expect(await read(`Notes/${PLUGIN}`)).toBe(`${PLUGIN} v1`);
      await sync();
      expect(await here()).toEqual(serverPaths());
      expect(notSynced()).toEqual([]);
    });

    it("so is one the app was closed before", async () => {
      await vaultAndWork();
      uploadedAs("Notes", "Wiki");
      deletedThere("Notes");
      const judge = engine.renamedElsewhere.bind(engine);
      vi.spyOn(engine, "renamedElsewhere").mockImplementation(async (...args: unknown[]) => {
        const move = await judge(...args);
        if (move) engine.started = false; // closed between the look and the move
        return move;
      });
      await engine.runReconcile(pair.id, await rt.poller.fetchSnapshot());
      expect((await here()).filter((path) => path.startsWith("Notes/"))).toContain(`Notes/${PLUGIN}`);
      start();
      await sync();
      await sync();
      expect(await here()).toEqual(serverPaths());
      expect(notSynced()).toEqual([]);
      expect(requests.filter((r) => r.startsWith("delete"))).toEqual([]);
    });

    describe("in a pair that only downloads", () => {
      const download = async (): Promise<void> => {
        await engine.handleRemoteChanges(pair.id, await rt.poller.fetchSnapshot());
        expect(rt.status, rt.errorMessage).toBe("idle");
      };

      it.each([["at once", false], ["when the new files were seen first", true]])("a vault keeps its plugins, %s", async (_when, early) => {
        await vaultAndWork();
        start({ syncMode: "pull" });
        await download();
        uploadedAs("Notes", "Wiki");
        if (early) await download();
        deletedThere("Notes");
        await download();
        expect(await here()).toEqual(serverPaths());
        expect(await read(`Wiki/${PLUGIN}`)).toBe(`${PLUGIN} v1`);
        expect(notSynced()).toEqual([]);
        const before = requests.length;
        await download();
        expect(requests.slice(before)).toEqual(["list"]);
      });

      it("also when the pair holds nothing else", async () => {
        await vault("Notes");
        start({ syncMode: "pull" });
        await download(); // the first listing that has the vault
        uploadedAs("Notes", "Wiki");
        save("Wiki/new.md", "new", 50);
        await download();
        deletedThere("Notes");
        await download();
        expect(await here()).toEqual(serverPaths());
        expect(notSynced()).toEqual([]);
      });

      it("a file with new content moves along as it is, and without an answer nothing is removed", async () => {
        await vaultAndWork();
        start({ syncMode: "pull" });
        await download();
        uploadedAs("Notes", "Wiki", { [`Wiki/${SETTINGS}`]: `${SETTINGS} v2` });
        deletedThere("Notes");
        beforeAnswer = () => { beforeAnswer = null; throw new Error("Request failed (503)"); };
        await download();
        expect((await here()).filter((path) => path.startsWith("Notes/"))).toHaveLength(1);
        rt.pullPlan.needsFull = true;
        await download();
        expect((await here()).filter((path) => path.startsWith("Notes/"))).toEqual([]);
        expect(await read(`Wiki/${PLUGIN}`)).toBe(`${PLUGIN} v1`);
        expect(await read(`Wiki/${SETTINGS}`)).toBe(`${SETTINGS} v1`);
        expect(notSynced()).toEqual([`Wiki/${SETTINGS}`]);
      });

      it("a session that ends meanwhile stops the pass, and nothing protected is removed", async () => {
        await vaultAndWork();
        start({ syncMode: "pull" });
        await download();
        uploadedAs("Notes", "Wiki");
        deletedThere("Notes");
        beforeAnswer = () => { throw new Error("SESSION_EXPIRED"); };
        await engine.handleRemoteChanges(pair.id, await rt.poller.fetchSnapshot());
        expect(rt.status).not.toBe("idle");
        expect((await here()).filter((path) => path.startsWith("Notes/.obsidian/"))).toEqual([`Notes/${LIST}`, `Notes/${SETTINGS}`, `Notes/${PLUGIN}`]);
      });
    });

    it("a pair that allows these files fetches and deletes them like any other", async () => {
      start({ allowSensitive: true });
      await vaultAndWork();
      uploadedAs("Notes", "Wiki");
      deletedThere("Notes");
      const sent = await sync();
      expect(sent).toContain(`fetch Wiki/${PLUGIN}`);
      expect(looks(sent)).toBe(0);
      expect(await here()).toEqual(serverPaths());
    });
  });

  describe("a left-over deleted here", () => {
    it.each([
      ["of what changed", () => sync()],
      ["of the whole folder", () => sync({ walk: true })],
      ["of the whole folder in parts", () => { engine.fullPlanWindow = () => 4; return sync({ walk: true }); }],
      ["at the start of the app", () => { start(); return sync(); }],
    ])("a pass %s deletes nothing that has another name on the server now", async (_which, pass) => {
      await vault("Notes");
      moveFolder("Notes", "Wiki");
      const all = serverPaths();
      await tornApart();
      await remove("Notes");
      await pass();
      await sync({ walk: true });
      expect(serverPaths()).toEqual(all);
      expect(requests.filter((r) => r.startsWith("delete"))).toEqual([]);
      expect(await here()).toEqual(all.filter((path) => ![LIST, PLUGIN, SETTINGS].includes(path.slice("Wiki/".length))));
      start({ allowSensitive: true });
      await sync();
      expect(await here()).toEqual(all);
    });

    it("nor when the refusal is no longer on record", async () => {
      await vault("Notes");
      moveFolder("Notes", "Wiki");
      const all = serverPaths();
      await tornApart();
      for (const path of notSynced()) index.clearError(pair.id, path);
      await remove("Notes");
      await sync();
      expect(serverPaths()).toEqual(all);
    });

    it.each([["the folder", ["Notes"]], ["one file after the other", [LIST, PLUGIN, SETTINGS].map((path) => `Notes/${path}`)]])("nor in a pair that was switched to upload only (%s)", async (_what, paths) => {
      await vault("Notes");
      moveFolder("Notes", "Wiki");
      const all = serverPaths();
      await tornApart();
      start({ syncMode: "push" });
      for (const path of paths) await rm(join(root, path), { recursive: true });
      await engine.handleLocalChanges(pair.id, paths.map((path) => ({ type: paths.length > 1 ? "unlink" : "unlinkDir", path: join(root, path) })));
      expect(serverPaths()).toEqual(all);
      expect(requests.filter((r) => r.startsWith("delete"))).toEqual([]);
      expect([LIST, PLUGIN, SETTINGS].map((path) => index.getFileByPath(pair.id, `Notes/${path}`))).toEqual([undefined, undefined, undefined]);
    });

    it("a file that is where the server has it is still deleted from a pair that only uploads", async () => {
      await vault("Notes");
      start({ syncMode: "push" });
      await rm(join(root, `Notes/${SETTINGS}`));
      await engine.handleLocalChanges(pair.id, [{ type: "unlink", path: join(root, `Notes/${SETTINGS}`) }]);
      expect(requests).toContain(`delete Notes/${SETTINGS}`);
    });

    it("nor for a rename that is refused for good", async () => {
      for (let i = 0; i < 20; i++) await write(`src/${i}.ts`, `${i}`, 9000);
      await write("drafts/tasks.json", "mine", 9000);
      await sync();
      moveFolder("drafts", ".vscode");
      await sync();
      await remove("drafts");
      await sync();
      await sync({ walk: true });
      expect(onServer(".vscode/tasks.json")?.versions).toEqual(["mine"]);
      expect(notSynced()).toContain(".vscode/tasks.json");
    });

    it("nor for an ordinary file that could not follow because its new place was taken", async () => {
      for (let i = 0; i < 20; i++) await write(`a/${i}.md`, `${i}`, 9000);
      await sync();
      await write("b/1.md", "made here");
      moveFolder("a", "b");
      await sync();
      expect(await read("a/1.md")).toBe("1");
      await remove("a/1.md");
      await sync();
      expect(onServer("b/1.md")?.versions).toEqual(["1"]);
      expect(notSynced()).toEqual(["b/1.md"]); // it says: rename one of them
      await remove("b/1.md");
      await write("b/mine.md", "made here");
      await sync();
      await sync();
      expect(onServer("b/mine.md")?.versions).toEqual(["made here"]);
      expect(onServer("b/1.md")?.versions).toEqual(["1"]);
      expect(await read("b/1.md")).toBe("1");
      expect(notSynced()).toEqual([]);
    });

    it("a protected file that is deleted where it belongs is deleted on the server, before and after a move", async () => {
      await vault("Notes");
      await remove(`Notes/${SETTINGS}`);
      expect(await sync()).toEqual(["list", `delete Notes/${SETTINGS}`]);
      moveFolder("Notes", "Wiki");
      await sync();
      await remove(`Wiki/${PLUGIN}`);
      expect(await sync()).toEqual(["list", `delete Wiki/${PLUGIN}`]);
    });

    it.runIf(indexPathKey("N") === indexPathKey("n"))("a folder renamed only in upper and lower case is the same place on this disk, so the deletion is sent", async () => {
      await vault("Notes");
      moveFolder("Notes", "notes");
      await remove(`Notes/${SETTINGS}`);
      expect(await sync()).toEqual(["list", `delete notes/${SETTINGS}`]);
      expect(notSynced()).toEqual([]);
    });
  });

  describe("edited here and on another computer", () => {
    const FILE = `Notes/${SETTINGS}`;
    const versions = (): string[] | undefined => onServer(FILE)?.versions;
    const V1 = `${SETTINGS} v1`;
    beforeEach(async () => { await vault("Notes"); });

    it("a later edit here goes up, and the version that was refused stays in the history", async () => {
      save(FILE, "from the laptop", 100);
      expect(await sync()).toEqual(["list"]);
      expect(await read(FILE)).toBe(V1);
      expect(notSynced()).toEqual([FILE]);
      await write(FILE, "saved here later");
      expect(await sync()).toEqual(["list", "ask", `send ${FILE}`]);
      expect(versions()).toEqual([V1, "from the laptop", "saved here later"]);
      expect(cards()).toEqual([]);
      expect(notSynced()).toEqual([]);
      expect([...rt.notices.keys()]).toEqual([]);
      expect(await sync({ walk: true })).toEqual(["list"]);
      await write(FILE, "and once more");
      expect(await sync()).toEqual(["list", `send ${FILE}`]);
    });

    it("the same when both were changed since the last pass", async () => {
      save(FILE, "from the laptop", 100);
      await write(FILE, "saved here later", 50);
      await sync();
      expect(versions()).toEqual([V1, "from the laptop", "saved here later"]);
      expect(cards()).toEqual([]);
    });

    it("an earlier edit here is not sent; it stays a question until there is a later one", async () => {
      await write(FILE, "saved here before", 200);
      save(FILE, "from the laptop", 100);
      for (let i = 0; i < 3; i++) expect(await sync({ walk: i === 2 })).toEqual(["list"]);
      expect(versions()).toEqual([V1, "from the laptop"]);
      expect(await read(FILE)).toBe("saved here before");
      expect(cards()).toEqual([FILE]);
      expect(notSynced()).toEqual([FILE]);
      await write(FILE, "saved here later");
      await sync();
      expect(versions()).toEqual([V1, "from the laptop", "saved here later"]);
      expect(cards()).toEqual([]);
    });

    describe.each(["keep-both", "last-write-wins"] as const)("%s", (conflictStrategy) => {
      beforeEach(async () => { start({ conflictStrategy }); await sync(); });

      it.each([["after the other version was refused", true], ["before the next pass", false]])("only saved again %s: nothing is sent and nothing is asked", async (_when, refusedFirst) => {
        save(FILE, "from the laptop", 100);
        if (refusedFirst) await sync();
        await write(FILE, V1);
        for (let i = 0; i < 3; i++) {
          expect((await sync({ walk: i === 2 })).filter((r) => r.startsWith("send"))).toEqual([]);
          expect(versions()).toEqual([V1, "from the laptop"]);
          expect(cards()).toEqual([]);
          expect(notSynced()).toEqual([FILE]);
        }
        expect(await sync()).toEqual(["list"]);
        await write(FILE, "a real edit");
        await sync();
        expect(versions()).toEqual([V1, "from the laptop", "a real edit"]);
        expect(notSynced()).toEqual([]);
      });

      it.each([["", false], [", also after a restart of the app", true]])("an earlier edit that is only saved again stays an earlier edit%s", async (_when, restart) => {
        await write(FILE, "saved here before", 200);
        save(FILE, "from the laptop", 100);
        await sync();
        if (restart) { start(); await sync(); }
        await write(FILE, "saved here before");
        for (let i = 0; i < 2; i++) await sync({ walk: true });
        expect(versions()).toEqual([V1, "from the laptop"]);
        expect(cards()).toEqual([FILE]);
        await write(FILE, "saved here later");
        await sync();
        await sync();
        expect(versions()).toEqual([V1, "from the laptop", "saved here later"]);
        expect(cards()).toEqual([]);
      });

      it("nobody can say whether it was edited: that is a question, and the next real edit goes up", async () => {
        index.upsertFile(pair.id, { ...index.getFileByPath(pair.id, FILE)!, contentHash: undefined });
        save(FILE, "from the laptop", 100);
        await write(FILE, V1, 50);
        await sync();
        await sync({ walk: true });
        expect(versions()).toEqual([V1, "from the laptop"]);
        expect(cards()).toEqual([FILE]);
        await write(FILE, V1.replace("v1", "v7"));
        await sync();
        await sync();
        expect(versions()).toEqual([V1, "from the laptop", V1.replace("v1", "v7")]);
        expect(cards()).toEqual([]);
      });

      it("a plugin installed by hand does not replace the settings that are on the server", async () => {
        const other = "Notes/.obsidian/plugins/calendar/data.json";
        save(other, "my settings", 9000);
        await sync();
        await write(other, "DEFAULTS");
        for (let i = 0; i < 3; i++) await sync({ walk: i === 1 });
        expect(onServer(other)?.versions).toEqual(["my settings"]);
        expect(await read(other)).toBe("DEFAULTS");
        expect(cards()).toEqual([other]);
      });
    });

    it("the server is asked again right before the edit is sent: a version saved after it is not replaced", async () => {
      save(FILE, "from the laptop", 100);
      await write(FILE, "saved here later", 50);
      beforeAnswer = () => { beforeAnswer = null; save(FILE, "from the phone", 20); };
      await sync();
      expect(versions()).toEqual([V1, "from the laptop", "from the phone"]);
      expect(cards()).toEqual([FILE]);
    });

    it("while the file is being uploaded already, it is not sent a second time", async () => {
      save(FILE, "from the laptop", 100);
      await write(FILE, "saved here later");
      const running = { pairId: pair.id, filePath: FILE };
      engine.activeTransfers.add(running);
      expect((await sync()).filter((r) => r !== "list")).toEqual([]);
      expect(versions()).toEqual([V1, "from the laptop"]);
      engine.activeTransfers.delete(running);
      await sync({ walk: true });
      expect(versions()).toEqual([V1, "from the laptop", "saved here later"]);
    });

    it("a question about a file that is deleted here goes away with it", async () => {
      await write(FILE, "saved here before", 200);
      save(FILE, "from the laptop", 100);
      await sync();
      expect(cards()).toEqual([FILE]);
      await remove(FILE);
      await sync();
      expect(cards()).toEqual([]);
      expect(notSynced()).toEqual([FILE]);
      expect(versions()).toEqual([V1, "from the laptop"]);
    });

    it("nothing is sent when nobody can say which one is later", async () => {
      save(FILE, "from the laptop", 100);
      await write(FILE, "in the same second", 100);
      onServer(FILE)!.at = Math.floor((await lstat(join(root, FILE))).mtimeMs / 1000);
      await sync();
      expect(cards()).toEqual([FILE]);
      await write(FILE, "later, but no answer", 50);
      const ask = vi.spyOn(client, "getFileIntegrity").mockResolvedValue(null);
      start();
      await sync();
      expect(ask).toHaveBeenCalledTimes(1);
      ask.mockRestore();
      expect(versions()).toEqual([V1, "from the laptop"]);
      expect(await read(FILE)).toBe("later, but no answer");
      expect(cards()).toEqual([FILE]);
    });

    it("a file that was never in sync here is no edit of the server's file", async () => {
      const other = `Notes/.obsidian/plugins/calendar/data.json`;
      save(other, "my settings", 9000);
      await sync();
      expect(await read(other)).toBeNull();
      await write(other, "DEFAULTS");
      await sync();
      await sync({ walk: true });
      expect(onServer(other)?.versions).toEqual(["my settings"]);
      expect(await read(other)).toBe("DEFAULTS");
      expect(cards()).toEqual([other]);
    });

    it("a version that arrives while the edit goes up is not replaced unseen", async () => {
      save(FILE, "from the laptop", 100);
      await write(FILE, "saved here later", 50);
      beforeUpload = () => { beforeUpload = null; save(FILE, "from the phone", 20); };
      await sync();
      expect(versions()).toEqual([V1, "from the laptop", "from the phone"]);
      await sync();
      expect(cards()).toEqual([FILE]);
      expect(versions()).toEqual([V1, "from the laptop", "from the phone"]);
    });

    it("a version the listing did not have yet: the later edit follows it, at the latest with the next pass", async () => {
      await write(FILE, "saved here later");
      beforeUpload = () => { beforeUpload = null; save(FILE, "from the laptop", 100); };
      await sync();
      expect(versions().slice(0, 2)).toEqual([V1, "from the laptop"]);
      await sync();
      expect(versions()).toEqual([V1, "from the laptop", "saved here later"]);
      expect(cards()).toEqual([]);
    });

    it("an upload that fails is tried again, and a deletion in between does not reach the refused version", async () => {
      save(FILE, "from the laptop", 100);
      await write(FILE, "saved here later");
      beforeUpload = () => { throw new Error("Upload failed (HTTP 500)"); };
      await sync();
      expect(versions()).toEqual([V1, "from the laptop"]);
      expect(index.getFileByPath(pair.id, FILE)?.remoteVersion).toBe(1);
      beforeUpload = null;
      await sync();
      expect(versions()).toEqual([V1, "from the laptop", "saved here later"]);
      expect(notSynced()).toEqual([]);
    });

    it("a connection that is lost while asking is no question for anyone: the next pass asks again", async () => {
      save(FILE, "from the laptop", 100);
      await write(FILE, "saved here later");
      beforeAnswer = () => { throw new Error("no answer"); };
      await sync();
      expect(versions()).toEqual([V1, "from the laptop"]);
      expect(await read(FILE)).toBe("saved here later");
      expect(cards()).toEqual([]);
      expect(notSynced()).toEqual([FILE]);
      beforeAnswer = null;
      await sync();
      expect(versions()).toEqual([V1, "from the laptop", "saved here later"]);
      expect(notSynced()).toEqual([]);
    });

    it("a pair that only downloads sends nothing", async () => {
      start({ syncMode: "pull" });
      const pull = async (): Promise<void> => engine.handleRemoteChanges(pair.id, await rt.poller.fetchSnapshot());
      await pull();
      save(FILE, "from the laptop", 100);
      await write(FILE, "saved here later");
      await pull();
      expect(versions()).toEqual([V1, "from the laptop"]);
      expect(await read(FILE)).toBe("saved here later");
    });

    it("a pair that allows these files keeps both versions, as for any other file", async () => {
      start({ allowSensitive: true });
      await sync();
      save(FILE, "from the laptop", 100);
      await write(FILE, "saved here later");
      await sync();
      await sync({ walk: true });
      expect(versions()).toEqual([V1, "from the laptop"]);
      expect(await read(FILE)).toBe("from the laptop");
      expect([...files.values()].map((f) => f.versions.at(-1))).toContain("saved here later");
    });
  });
});
