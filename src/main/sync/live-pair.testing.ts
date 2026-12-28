/**
 * A real SyncEngine on a real folder, with its real index, watcher and poller,
 * against a server that lives in memory. For tests that ask what is left on
 * this computer, on the server and in both trashes afterwards, rather than
 * which calls were made.
 */
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { SyncEngine } from "./index";
import { NULL_ENV } from "./env-provider";
import { RemoteRefusedError } from "./remote-client";
import { VersionConflictError, VersionTargetGoneError } from "./upload-metadata";
import { closeSyncIndex, saveConfig, setSyncDataDir } from "./config";
import { noteWithheldFolders } from "./deletion-guard";
import { DEFAULT_SYNC_CONFIG, type SyncMode, type SyncPair } from "./types";

const ROOT_FOLDER = "root";

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

export async function until(what: string, ok: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await sleep(10);
  }
}

export interface CloudFile {
  id: string;
  name: string;
  folderId: string;
  bytes: Buffer;
  version: number;
  updatedAt: number;
  /** Whole seconds, as the server keeps it; null when the uploader sent none. */
  sourceModifiedAt: number | null;
  /** False for a file the server never hashed. */
  hashed: boolean;
  /** Every version's content, oldest first. */
  history: string[];
}

/** The server's side of a pair: files with versions, folders and a trash. */
export class FakeCloud {
  readonly files = new Map<string, CloudFile>();
  readonly folders = new Map<string, { id: string; name: string; parent_id: string | null; file_count: number }>();
  /** What was deleted here, as "name=content". */
  readonly trash: string[] = [];
  /** One line per request that reads or changes a file. */
  readonly calls: string[] = [];
  /**
   * Runs before a request is answered; throwing makes the request fail. Keyed
   * by the client method, or "copy" for the server-side copy.
   */
  readonly before: Record<string, ((...args: any[]) => unknown) | undefined> = {};
  /** Runs after a request took effect; throwing loses the answer. */
  readonly after: Record<string, ((...args: any[]) => unknown) | undefined> = {};
  /** Whether sync is still switched on for the folder on the web. */
  syncEnabled = true;
  /** Whether the list carries the hashes it is asked for; an older server never does. */
  listsHashes = true;
  /**
   * Why a folder is turned down, null to take it. Asked for one by one it gets
   * this answer; from a batch it is left out without a word, as the server does.
   */
  refusesFolder: (name: string, parentId: string) => { status: number; error: string } | null = () => null;
  /**
   * Folders that are locked on the web. A listing leaves out what is in them,
   * deletions too, and names them; that somebody locked or opened one is no
   * change of any file or folder in it.
   */
  readonly locked = new Set<string>();
  /** Client methods the engine asked for that this server does not have. */
  readonly unknown = new Set<string>();
  private seq = 0;
  private removed: { id: string; at: number; folderId: string; withLock: boolean }[] = [];
  private pending = new Map<string, Buffer>();

  /** Somebody else saves a file on the server: a new one, or a new version. */
  put(name: string, content: string, opts: { folderId?: string; sourceModifiedAt?: number | null; hashed?: boolean } = {}): CloudFile {
    const folderId = opts.folderId ?? ROOT_FOLDER;
    return this.store(this.find(name, folderId)?.id ?? null, name, folderId, Buffer.from(content), opts.sourceModifiedAt ?? null, opts.hashed ?? true);
  }

  find(name: string, folderId = ROOT_FOLDER): CloudFile | undefined {
    return [...this.files.values()].find((f) => f.name === name && f.folderId === folderId);
  }

  remove(name: string): void {
    const f = this.find(name);
    if (f) this.drop(f.id);
  }

  removeId(id: string): void {
    this.drop(id);
  }

  /** Somebody takes a file out of the trash again. */
  restore(file: CloudFile): void {
    file.updatedAt = Math.floor(Date.now() / 1000);
    this.files.set(file.id, file);
    this.removed = this.removed.filter((r) => r.id !== file.id);
  }

  /** Somebody moves a folder to the trash, with all that is in it. */
  removeFolder(id: string): void {
    for (const f of [...this.files.values()]) if (f.folderId === id) this.drop(f.id, this.lockOver(id) !== null);
    for (const d of [...this.folders.values()]) if (d.parent_id === id) this.removeFolder(d.id);
    this.folders.delete(id);
    this.locked.delete(id);
  }

  /** The topmost locked folder that this one is or lies in, null when it is open. */
  private lockOver(folderId: string | null): string | null {
    if (!folderId) return null;
    return this.lockOver(this.folders.get(folderId)?.parent_id ?? null) ?? (this.locked.has(folderId) ? folderId : null);
  }

  /** Name to content of everything that is not in the trash. */
  contents(): Record<string, string> {
    return Object.fromEntries([...this.files.values()]
      .sort((a, b) => (a.name < b.name ? -1 : 1))
      .map((f) => [f.name, f.bytes.toString()]));
  }

  /** A folder's path below the pair's own folder, "" for that one. */
  pathOf(folderId: string | null): string {
    const folder = folderId ? this.folders.get(folderId) : undefined;
    if (!folder) return "";
    const above = this.pathOf(folder.parent_id);
    return above ? `${above}/${folder.name}` : folder.name;
  }

  /** Path to content of everything that is not in the trash. */
  tree(): Record<string, string> {
    return Object.fromEntries([...this.files.values()]
      .map((f): [string, string] => [[this.pathOf(f.folderId), f.name].filter(Boolean).join("/"), f.bytes.toString()])
      .sort(([a], [b]) => (a < b ? -1 : 1)));
  }

  /** The same as put(), at a path: its folders are made as well. */
  putAt(relPath: string, content: string): CloudFile {
    const names = relPath.split("/");
    const name = names.pop()!;
    let folderId = ROOT_FOLDER;
    for (const n of names) folderId = this.folder(n, folderId).id;
    return this.put(name, content, { folderId });
  }

  private store(id: string | null, name: string, folderId: string, bytes: Buffer, sourceModifiedAt: number | null, hashed = true): CloudFile {
    const file: CloudFile = (id && this.files.get(id)) || {
      id: id ?? `file-${++this.seq}`, name, folderId, bytes, version: 0, updatedAt: 0, sourceModifiedAt: null, hashed, history: [],
    };
    file.bytes = bytes;
    file.version++;
    file.updatedAt = Math.floor(Date.now() / 1000);
    file.sourceModifiedAt = sourceModifiedAt;
    file.hashed = hashed;
    file.history.push(bytes.toString());
    this.files.set(file.id, file);
    return file;
  }

  private drop(id: string, withLock = false): boolean {
    const f = this.files.get(id);
    if (!f) return false;
    this.trash.push(`${f.name}=${f.bytes.toString()}`);
    this.files.delete(id);
    this.removed.push({ id, at: Math.floor(Date.now() / 1000), folderId: f.folderId, withLock });
    return true;
  }

  private row(f: CloudFile, withHash = false): Record<string, unknown> {
    return {
      id: f.id, name: f.name, folder_id: f.folderId, size_bytes: f.bytes.length, mime_type: "text/plain", extension: "txt",
      region: "auto", updated_at: f.updatedAt, current_version: f.version, source_modified_at: f.sourceModifiedAt,
      ...(withHash ? { content_hash: f.hashed ? sha256(f.bytes) : null } : {}),
    };
  }

  /** The RemoteClient the engine talks to. */
  client(): any {
    const cloud = this;
    const call = async (key: string, line: string, args: unknown[], run: () => unknown): Promise<any> => {
      if (line) cloud.calls.push(line);
      await cloud.before[key]?.(...args);
      const out = await run();
      await cloud.after[key]?.(...args);
      return out;
    };
    const nameOf = (id: string | null): string => (id ? cloud.files.get(id)?.name ?? id : "");
    const land = async (id: string, abs: string, beforeReplace?: () => Promise<void>, landing: "replace" | "create" = "replace"): Promise<void> => {
      const f = cloud.files.get(id);
      if (!f) throw new Error("Download failed: HTTP 404");
      const bytes = f.bytes;
      if (beforeReplace) await beforeReplace();
      // Like the real client: a "create" landing refuses a file that appeared at the path (link(), EEXIST).
      if (landing === "create" && await stat(abs).then(() => true, () => false)) throw new LocalChangedDuringDownloadError(basename(abs));
      await writeFile(abs, bytes);
    };
    const api: Record<string, any> = {
      hasSession: async () => true,
      getCurrentUserId: async () => "me",
      getWorkspaceRegion: async () => "auto",
      clearProxyCache: () => {}, clearCookieCache: () => {}, setBandwidthLimits: () => {}, setAppVisible: () => {},
      getFolderSyncFlag: (id: string) => call("getFolderSyncFlag", "", [id], () => cloud.syncEnabled),
      setFolderSyncFlag: async (_id: string, on: boolean) => { cloud.syncEnabled = on; }, setFileSyncFlag: async () => {}, batchSetFileSyncFlags: async () => {},
      fetchSnapshotSummary: async () => null,
      fetchSnapshotFast: (_ws: string, _root: string, since?: number, _p?: unknown, onPage?: (page: unknown) => void, opts: { hashes?: boolean } = {}) =>
        call("fetchSnapshotFast", since ? "list changes" : "list", [since], () => {
          const withHash = opts.hashes === true && cloud.listsHashes;
          const files = [...cloud.files.values()].filter((f) => (!since || f.updatedAt >= since) && !cloud.lockOver(f.folderId)).map((f) => cloud.row(f, withHash));
          const folders = [...cloud.folders.values()].filter((f) => !cloud.lockOver(f.id)).map((f) => ({ ...f }));
          const withheld = new Set([ROOT_FOLDER, ...cloud.folders.keys()].map((id) => cloud.lockOver(id)).filter((id): id is string => id !== null));
          noteWithheldFolders(_ws, _root, [...withheld]);
          const deleted = { files: since ? cloud.removed.filter((r) => r.at >= since && !r.withLock && !cloud.lockOver(r.folderId)).map((r) => r.id) : [], folders: [] };
          const answer = { deleted, truncated: false, foldersComplete: true, withheld };
          if (!onPage) return { files, folders, ...answer };
          onPage({ files, folders });
          return { files: [], folders: [], ...answer };
        }),
      getFileIntegrity: (id: string) => call("getFileIntegrity", `look at ${nameOf(id)}`, [id], () => {
        const f = cloud.files.get(id);
        return f ? {
          id, sizeBytes: f.bytes.length, version: f.version, updatedAt: f.updatedAt,
          contentHash: f.hashed ? sha256(f.bytes) : null,
        } : null;
      }),
      findFileInFolder: (_ws: string, folderId: string, name: string, size: number) => call("findFileInFolder", `find ${name}`, [name], () => {
        const f = cloud.find(name, folderId);
        return f && f.bytes.length === size ? cloud.row(f) : null;
      }),
      requestManifest: (_ws: string, _root: string, _region: string, files: any[]) => call("requestManifest", `offer ${files.map((f) => f.name).join(", ")}`, [files], () => {
        // The server signs nothing for a folder, name and size it already holds.
        const wanted = files.filter((f) => cloud.find(f.name, f.folder_id)?.bytes.length !== f.size);
        return {
          uploads: wanted.map((f) => {
            const fileId = `file-${++cloud.seq}`;
            return { relPath: f.relPath, name: f.name, size: f.size, folderId: f.folder_id, fileId, r2Key: fileId, url: fileId, contentType: "text/plain", ext: "txt" };
          }),
          refused: [], skipped: files.length - wanted.length,
        };
      }),
      uploadToPresignedUrl: (url: string, abs: string) => call("uploadToPresignedUrl", "", [abs], async () => {
        const bytes = await readFile(abs);
        cloud.pending.set(url, bytes);
        return { md5: createHash("md5").update(bytes).digest("hex") };
      }),
      commitUploads: (_ws: string, _region: string, files: any[]) => call("commitUploads", `commit ${files.map((f) => f.name).join(", ")}`, [files], () => {
        const results = new Map();
        const refused = new Map();
        for (const f of files) {
          if (cloud.find(f.name, f.folder_id)) {
            refused.set(f.file_id, "A file with this name already exists in the destination folder");
            continue;
          }
          const stored = cloud.store(f.file_id, f.name, f.folder_id, cloud.pending.get(f.r2_key)!, f.source_modified_at ?? null);
          results.set(f.file_id, { version: stored.version, updatedAt: stored.updatedAt });
        }
        return { committed: results.size, results, refused, conflicts: new Map() };
      }),
      uploadFile: (abs: string, _ws: string, folderId: string, _region: string, id: string | null, _p: unknown, opts: { expectedVersion?: number | null } = {}) =>
        call("uploadFile", `send ${basename(abs)}`, [abs, id, opts], async () => {
          const target = id ? cloud.files.get(id) : cloud.find(basename(abs), folderId);
          // The real client raises this when the file an upload names a new
          // version of is gone from the server (remote-client.ts); the engine
          // then sends the file as new.
          if (id && !target) throw new VersionTargetGoneError(id);
          if (target && opts.expectedVersion != null && target.version !== opts.expectedVersion) throw new VersionConflictError(target.version);
          const s = await stat(abs);
          const f = cloud.store(target?.id ?? null, target?.name ?? basename(abs), target?.folderId ?? folderId, await readFile(abs), Math.floor(s.mtimeMs / 1000));
          return { fileId: f.id, name: f.name, version: f.version, updatedAt: f.updatedAt };
        }),
      downloadFile: (id: string, abs: string, _size: number, _p: unknown, _safe: unknown, beforeReplace?: () => Promise<void>, landing?: "replace" | "create") =>
        call("downloadFile", `fetch ${nameOf(id)}`, [id, abs], () => land(id, abs, beforeReplace, landing)),
      requestDownloadManifest: async (_ws: string, ids: string[]) =>
        new Map(ids.filter((id) => cloud.files.has(id)).map((id) => [id, { url: id, name: nameOf(id), size: cloud.files.get(id)!.bytes.length }])),
      downloadFromPresignedUrl: (id: string, abs: string, _size: number, _p: unknown, _safe: unknown, beforeReplace?: () => Promise<void>, landing?: "replace" | "create") =>
        call("downloadFromPresignedUrl", `fetch ${nameOf(id)}`, [id, abs], () => land(id, abs, beforeReplace, landing)),
      deleteFile: (id: string) => call("deleteFile", `delete ${nameOf(id)}`, [id], () => { cloud.drop(id); }),
      deleteFilesBatch: (_ws: string, ids: string[]) => call("deleteFilesBatch", `delete ${ids.map(nameOf).join(", ")}`, [ids], () => {
        const deletedIds = ids.filter((id) => cloud.drop(id));
        return { deleted: deletedIds.length, deletedIds };
      }),
      renameFile: (id: string, name: string) => call("renameFile", `rename ${nameOf(id)} to ${name}`, [id, name], () => {
        const f = cloud.files.get(id);
        if (f) { f.name = name; f.updatedAt = Math.floor(Date.now() / 1000); }
      }),
      moveFile: (id: string, folderId: string | null) => call("moveFile", "", [id, folderId], () => {
        const f = cloud.files.get(id);
        if (f) { f.folderId = folderId ?? ROOT_FOLDER; f.updatedAt = Math.floor(Date.now() / 1000); }
      }),
      createFolder: (_ws: string, name: string, parentId: string | null) =>
        call("createFolder", "", [name], () => {
          const no = cloud.refusesFolder(name, parentId ?? ROOT_FOLDER);
          if (no) throw new RemoteRefusedError(no.error, no.status);
          return cloud.folder(name, parentId ?? ROOT_FOLDER).id;
        }),
      createFoldersBatch: (_ws: string, folders: { name: string; parent_id: string | null }[]) =>
        call("createFoldersBatch", "", [folders], () =>
          new Map(folders
            .filter((f) => !cloud.refusesFolder(f.name, f.parent_id ?? ROOT_FOLDER))
            .map((f) => [`${f.parent_id ?? "null"}:${f.name}`, cloud.folder(f.name, f.parent_id ?? ROOT_FOLDER).id]))),
      requestJson: (path: string, opts: { method?: string; body?: any } = {}) => {
        const id = /^\/api\/files\/([^/]+)\/copy$/.exec(path)?.[1];
        if (!id || opts.method !== "POST") throw new Error(`fake server: no ${opts.method ?? "GET"} ${path}`);
        const { folder_id: folderId, name } = opts.body;
        return call("copy", `copy ${nameOf(id)} to ${name}`, [id, name], () => {
          const f = cloud.files.get(id);
          if (!f) return { status: 404, data: { ok: false, error: "File not found" } };
          if (name.length > 255) return { status: 400, data: { ok: false, error: "Name too long (max 255)" } };
          if (cloud.find(name, folderId)) return { status: 409, data: { ok: false, error: "A file with this name already exists in the target folder" } };
          const copy = cloud.store(null, name, folderId, f.bytes, f.sourceModifiedAt, f.hashed);
          return { status: 201, data: { ok: true, file_id: copy.id, name } };
        });
      },
    };
    return new Proxy(api, {
      get: (target, key: string) => {
        if (key in target) return target[key];
        if (key === "then") return undefined;
        return () => { cloud.unknown.add(key); throw new Error(`fake server: no ${key}`); };
      },
    });
  }

  folder(name: string, parentId: string = ROOT_FOLDER): { id: string; name: string; parent_id: string | null; file_count: number } {
    const known = [...this.folders.values()].find((f) => f.name === name && f.parent_id === parentId);
    if (known) return known;
    const folder = { id: `folder-${++this.seq}`, name, parent_id: parentId, file_count: 0 };
    this.folders.set(folder.id, folder);
    return folder;
  }
}

/** One pair, its folder on this computer, and the engine that syncs it. */
export class LivePair {
  engine: any;
  pair!: SyncPair;
  /** Pairs of the same engine that start before this one, each with a folder of its own. */
  readonly others: SyncPair[] = [];
  base!: string;
  root!: string;
  /** Activity lines of the engine, across restarts. */
  readonly log: string[] = [];
  /** What went to this computer's trash, as "name=content". */
  readonly trashed: string[] = [];
  /** Runs on every new engine before it starts. */
  prepare: (engine: any) => void = () => {};
  private config: Record<string, unknown> = {};

  private constructor(readonly cloud: FakeCloud) {}

  static async create(
    cloud: FakeCloud,
    syncMode: SyncMode,
    opts: { pair?: Partial<SyncPair>; others?: Partial<SyncPair>[]; config?: Record<string, unknown> } = {},
  ): Promise<LivePair> {
    const live = new LivePair(cloud);
    live.base = await mkdtemp(join(tmpdir(), "dosya-live-pair-"));
    live.root = join(live.base, "files");
    live.config = opts.config ?? {};
    await mkdir(live.root);
    await mkdir(join(live.base, "trash"));
    live.pair = {
      id: "pair", workspaceId: "ws", workspaceName: "Workspace", remoteFolderId: ROOT_FOLDER, remoteFolderName: "Root",
      localPath: live.root, selectiveFolders: [], excludedPatterns: [], region: "auto", pollIntervalMs: 200,
      syncMode, conflictStrategy: "keep-both", enabled: true, createdAt: 1, ...opts.pair,
    };
    for (const [i, other] of (opts.others ?? []).entries()) {
      const localPath = join(live.base, `other-${i + 1}`);
      await mkdir(localPath);
      live.others.push({ ...live.pair, id: `other-${i + 1}`, localPath, ...other });
    }
    return live;
  }

  /** The app starts: a new engine over the folder's own index and config. */
  async start(): Promise<void> {
    closeSyncIndex();
    setSyncDataDir(join(this.base, "appdata"));
    await saveConfig({ ...DEFAULT_SYNC_CONFIG, ...this.config, pairs: [...this.others, this.pair] });
    const engine: any = new SyncEngine("https://example.test", {
      ...NULL_ENV,
      userDataDir: join(this.base, "appdata"),
      trashItem: async (abs: string) => {
        this.trashed.push(`${basename(abs)}=${await readFile(abs, "utf8")}`);
        await rename(abs, join(this.base, "trash", `${this.trashed.length}-${basename(abs)}`));
      },
    });
    engine.client = this.cloud.client();
    engine.unlinkSettleMs = 50;
    const write = engine.log.bind(engine);
    engine.log = (pairId: string, message: string) => { this.log.push(message); write(pairId, message); };
    this.engine = engine;
    // Files are saved in one go here, and nobody is typing in them.
    engine.isFileStable = async () => true;
    this.prepare(engine);
    await engine.start();
    if (this.rt?.watcher) this.rt.watcher.debounceMs = 150;
  }

  async restart(): Promise<void> {
    await this.engine.stop();
    await this.start();
  }

  async close(): Promise<void> {
    await this.engine?.stop().catch(() => {});
    await sleep(50); // stragglers of the stopped engine still read the index
    closeSyncIndex();
    await rm(this.base, { recursive: true, force: true });
  }

  get rt(): any {
    return this.engine.runtimes.get(this.pair.id);
  }

  status(): string {
    return this.rt?.status ?? "none";
  }

  /** Nothing running, nothing buffered, and it stays that way for `quietMs`. */
  async idle(quietMs = 300): Promise<void> {
    let since = 0;
    await until(`the pair to be idle (it is ${this.status()}: ${this.rt?.errorMessage ?? ""})`, () => {
      const rt = this.rt;
      const busy = !rt || rt.syncing || rt.status !== "idle" || rt.queuedEvents.size > 0 || this.engine.activeTransfers.size > 0;
      if (busy) since = 0;
      else if (since === 0) since = Date.now();
      return since !== 0 && Date.now() - since >= quietMs;
    });
  }

  /** Two polls later: the first one may have been under way already. */
  async nextPoll(rt = this.rt): Promise<void> {
    const polls = (): number => this.cloud.calls.filter((c) => c.startsWith("list")).length;
    for (let i = 0; i < 2; i++) {
      const before = polls();
      rt.poller.triggerNow();
      await until("a poll", () => polls() > before && !rt.poller.polling);
    }
    await this.idle();
  }

  /** The whole listing, as the app takes it once an hour. */
  async fullListing(rt = this.rt): Promise<void> {
    rt.poller.lastFullSnapshotAt = 0;
    await this.nextPoll(rt);
  }

  /** The Sync now button. */
  async syncNow(): Promise<void> {
    this.engine.syncNow(this.pair.id);
    await this.idle();
  }

  /** Two more cycles, the way the Sync now button runs them. */
  async twoMoreCycles(): Promise<void> {
    for (let i = 0; i < 2; i++) await this.syncNow();
  }

  async save(relPath: string, content: string): Promise<void> {
    const abs = join(this.root, relPath);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content);
  }

  /** Relative path to content of every file in the sync folder. */
  async disk(): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    const walk = async (dir: string, prefix: string): Promise<void> => {
      for (const e of (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
        if (e.isDirectory()) { await walk(join(dir, e.name), `${prefix}${e.name}/`); continue; }
        if (e.name.startsWith("._")) continue; // macOS writes these itself on a disk like exFAT
        const content = await readFile(join(dir, e.name), "utf8").catch(() => null); // renamed since it was listed
        if (content !== null) out[prefix + e.name] = content;
      }
    };
    await walk(this.root, "");
    return out;
  }

  conflicts(): any[] {
    return this.engine.getConflicts();
  }

  notice(kind: string): string | undefined {
    return this.rt?.notices.get(kind)?.message;
  }

  errors(): { filePath: string; error: string; kind?: string }[] {
    return this.engine.index.listErrors(this.pair.id, 100);
  }
}
