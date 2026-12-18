/**
 * The dosya drive's brain: answers Windows' Cloud Files callbacks, mirrors
 * local edits up to dosya, and keeps opened folders current.
 *
 * Electron-free and Windows-free by construction: the addon, the server and
 * the file system come in as interfaces (CloudFiles, DriveApi, DriveFs), so
 * every rule here runs under node --test on any OS.
 *
 * Safety rules, all enforced here:
 * - Nothing is ever deleted on the server permanently: deletes go to the
 *   dosya trash (DriveApi.trashFile/trashFolder use trash_only).
 * - A rename or move that would leave the drive, change workspace, or touch
 *   a workspace folder itself is refused: Explorer shows the refusal, and the
 *   item stays where it was.
 * - A local edit that loses a race with someone else's newer version is kept,
 *   as a "(conflict)" copy next to the original, never overwritten.
 * - Refresh never touches an item that is not a placeholder or not in sync:
 *   those are local changes still on their way up.
 */
import { win32 } from "node:path";
import {
  alignedRange,
  decodeIdentity,
  encodeIdentity,
  parentFolderOf,
  planChildren,
  planRefresh,
  planWorkspaces,
  type Identity,
  type LocalChild,
  type PlaceholderEntry,
  type Planned,
} from "./model.ts";
import type { DriveApi } from "./api.ts";

// Windows paths on every OS: the drive only exists on Windows, and its tests
// run on macOS and Linux too.
const { basename, dirname, extname, join, relative, isAbsolute } = win32;

export interface CfRequest {
  connectionKey: string;
  transferKey: string;
  requestKey: string;
  path: string;
  identity: string;
  targetPath?: string;
  pattern?: string;
  offset: number;
  length: number;
  fileSize: number;
  isDirectory: boolean;
  processImage?: string;
}

export interface PlaceholderInfo {
  isPlaceholder: boolean;
  inSync: boolean;
  partial: boolean;
  isDirectory: boolean;
  pinned: boolean;
  unpinned: boolean;
  size: number;
  identity?: string;
}

/** The native addon's surface (native/windows/DosyaCloudFiles/src/addon.cpp). */
export interface CloudFiles {
  syncRootId(accountId: string): string;
  register(opts: { id: string; path: string; displayName: string; iconResource: string; version: string; recycleBinUri?: string }): Promise<void>;
  /**
   * Start the packaged app (AUMID) with `args`, as the Share panel does, and
   * resolve with its exit code (-1: timed out). That copy has the package's
   * identity. Rejects when the package is not registered.
   */
  runInPackage?(aumid: string, args: string, timeoutMs: number): Promise<number>;
  unregister(id: string): Promise<void>;
  connect(root: string, cb: (kind: string, req: CfRequest) => void): string;
  disconnect(): void;
  transferPlaceholders(req: CfRequest, entries: PlaceholderEntry[], ok: boolean): number;
  transferData(req: CfRequest, offset: number, data: Uint8Array | null, ok: boolean): number;
  ackDelete(req: CfRequest, ok: boolean): number;
  ackRename(req: CfRequest, ok: boolean): number;
  createPlaceholders(baseDir: string, entries: PlaceholderEntry[]): number[];
  convertToPlaceholder(path: string, identity: string, markInSync: boolean): number;
  updatePlaceholder(path: string, opts: { identity?: string; size?: number; mtimeMs?: number; isDirectory?: boolean; markInSync?: boolean; dehydrate?: boolean }): number;
  setInSync(path: string, inSync: boolean): number;
  placeholderInfo(path: string): PlaceholderInfo | null;
  hydrate(path: string): Promise<number>;
  dehydrate(path: string): Promise<number>;
  setPinState(path: string, state: "pinned" | "unpinned" | "unspecified"): number;
  /** Files of a Share panel activation (win-shell/identity.ts); absent on older addons. */
  shareTargetFiles?(): string[];
}

export interface DriveFs {
  readdir(dir: string): Promise<string[]>;
  rm(path: string): Promise<void>;
  /** Size and mtime, or null when gone. */
  stat(path: string): Promise<{ size: number; mtimeMs: number; isDirectory: boolean } | null>;
  /** A copy of `from` named `name` in a private temp folder, for conflict uploads. */
  tempCopy(from: string, name: string): Promise<string>;
}

/** Streams bytes [start, end) of a presigned URL. */
export type RangeReader = (url: string, start: number, end: number, signal: AbortSignal) => AsyncIterable<Uint8Array>;

export interface DriveLog {
  info(msg: string): void;
  warn(msg: string, err?: unknown): void;
}

export interface ProviderDeps {
  cf: CloudFiles;
  api: DriveApi;
  fs: DriveFs;
  readRange: RangeReader;
  root: string;
  log: DriveLog;
  /** Folders whose listing was handed to Windows, kept across restarts for refresh. */
  populated?: Iterable<string>;
  onPopulatedChange?: (dirs: string[]) => void;
  now?: () => number;
}

/** What one transfer hands cfapi at a time. */
export const TRANSFER_CHUNK = 1024 * 1024;
/** Presigned URLs live 300 s; use one for at most this long. */
export const URL_TTL_MS = 240_000;
/** Explorer writes in bursts; act once a path has been quiet this long. */
export const SETTLE_MS = 1500;
/** Folders refreshed at most this many at a time, most recently opened first. */
export const MAX_REFRESH_DIRS = 300;

/** Office and editor scratch files that never belong in the cloud. */
export function isScratchName(name: string): boolean {
  const n = name.toLowerCase();
  return n.startsWith("~$") || n.endsWith(".tmp") || n.endsWith(".crdownload") || n.endsWith(".partial") ||
    n === "desktop.ini" || n === "thumbs.db" || n.startsWith(".~lock.") || n.endsWith(".dosya-sync-tmp");
}

export function conflictName(name: string, when: Date): string {
  const ext = extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  const stamp = when.toISOString().slice(0, 16).replace("T", " ").replace(":", ".");
  return `${stem} (conflict ${stamp})${ext}`;
}

export class DriveProvider {
  private readonly d: ProviderDeps;
  private readonly transfers = new Map<string, AbortController>();
  private readonly urls = new Map<string, { url: string; at: number }>();
  private readonly populated: string[] = [];
  private readonly pending = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly busy = new Set<string>();
  private connected = false;
  lastError: string | null = null;
  skipped = 0;

  constructor(deps: ProviderDeps) {
    this.d = deps;
    for (const p of deps.populated ?? []) this.populated.push(p);
  }

  private now(): number {
    return this.d.now ? this.d.now() : Date.now();
  }

  start(): void {
    if (this.connected) return;
    this.d.cf.connect(this.d.root, (kind, req) => void this.onCallback(kind, req));
    this.connected = true;
  }

  stop(): void {
    for (const c of this.transfers.values()) c.abort();
    this.transfers.clear();
    for (const t of this.pending.values()) clearTimeout(t);
    this.pending.clear();
    if (this.connected) this.d.cf.disconnect();
    this.connected = false;
  }

  isConnected(): boolean {
    return this.connected;
  }

  // ── callbacks ───────────────────────────────────────────────────────

  async onCallback(kind: string, req: CfRequest): Promise<void> {
    try {
      switch (kind) {
        case "fetchPlaceholders": return await this.fetchPlaceholders(req);
        case "fetchData": return await this.fetchData(req);
        case "cancelFetchData": this.transfers.get(req.transferKey)?.abort(); return;
        case "notifyDelete": return await this.notifyDelete(req);
        case "notifyRename": return await this.notifyRename(req);
        default: return;
      }
    } catch (err) {
      this.d.log.warn(`[drive] ${kind} failed`, err);
    }
  }

  private markPopulated(dir: string): void {
    const i = this.populated.indexOf(dir);
    if (i >= 0) this.populated.splice(i, 1);
    this.populated.unshift(dir);
    if (this.populated.length > MAX_REFRESH_DIRS) this.populated.length = MAX_REFRESH_DIRS;
    this.d.onPopulatedChange?.([...this.populated]);
  }

  private async listing(id: Identity): Promise<Planned | null> {
    if (id.kind === "root") return planWorkspaces(await this.d.api.listWorkspaces());
    const parent = parentFolderOf(id);
    if (!parent) return null;
    const { folders, files } = await this.d.api.listChildren(parent.w, parent.folderId);
    return planChildren(parent.w, folders, files);
  }

  private async fetchPlaceholders(req: CfRequest): Promise<void> {
    const id = decodeIdentity(req.identity);
    let planned: Planned | null = null;
    try {
      planned = id ? await this.listing(id) : null;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.d.log.warn("[drive] listing failed", err);
    }
    if (!planned) {
      this.d.cf.transferPlaceholders(req, [], false);
      return;
    }
    this.skipped += planned.skipped.length;
    const hr = this.d.cf.transferPlaceholders(req, planned.entries, true);
    if (hr !== 0) this.d.log.warn(`[drive] transferPlaceholders hr=${hr} for ${req.path}`);
    this.markPopulated(req.path);
  }

  private async urlFor(fileId: string, version: number): Promise<string> {
    const key = `${fileId}@${version}`;
    const hit = this.urls.get(key);
    if (hit && this.now() - hit.at < URL_TTL_MS) return hit.url;
    const { url } = await this.d.api.downloadUrl(fileId, version);
    this.urls.set(key, { url, at: this.now() });
    if (this.urls.size > 500) this.urls.delete(this.urls.keys().next().value as string);
    return url;
  }

  private async fetchData(req: CfRequest): Promise<void> {
    const id = decodeIdentity(req.identity);
    if (id?.kind !== "file") {
      this.d.cf.transferData(req, req.offset, null, false);
      return;
    }
    const controller = new AbortController();
    this.transfers.set(req.transferKey, controller);
    const { start, end } = alignedRange(req.offset, req.length, req.fileSize);
    let pos = start;
    let held: Uint8Array[] = [];
    let heldBytes = 0;
    const flush = (all: boolean): void => {
      while (heldBytes >= TRANSFER_CHUNK || (all && heldBytes > 0)) {
        const take = all ? heldBytes : TRANSFER_CHUNK;
        const out = new Uint8Array(take);
        let filled = 0;
        while (filled < take) {
          const head = held[0];
          const n = Math.min(head.length, take - filled);
          out.set(head.subarray(0, n), filled);
          filled += n;
          if (n === head.length) held.shift();
          else held[0] = head.subarray(n);
        }
        heldBytes -= take;
        const hr = this.d.cf.transferData(req, pos, out, true);
        if (hr !== 0) throw new Error(`transferData hr=${hr}`);
        pos += take;
      }
    };
    try {
      if (end > start) {
        const url = await this.urlFor(id.f, id.v);
        for await (const chunk of this.d.readRange(url, start, end, controller.signal)) {
          held.push(chunk);
          heldBytes += chunk.length;
          flush(false);
        }
        flush(true);
        if (pos !== end) throw new Error(`short read: ${pos - start} of ${end - start} bytes`);
      }
    } catch (err) {
      held = [];
      if (!controller.signal.aborted) {
        this.lastError = err instanceof Error ? err.message : String(err);
        this.d.log.warn(`[drive] download failed for ${basename(req.path)}`, err);
        this.d.cf.transferData(req, pos, null, false);
      }
    } finally {
      this.transfers.delete(req.transferKey);
    }
  }

  private async notifyDelete(req: CfRequest): Promise<void> {
    const id = decodeIdentity(req.identity);
    let ok = false;
    try {
      if (id?.kind === "file") {
        await this.d.api.trashFile(id.f);
        ok = true;
      } else if (id?.kind === "folder") {
        await this.d.api.trashFolder(id.d);
        ok = true;
      }
      // A workspace folder, or the root: not deleted from here.
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.d.log.warn(`[drive] delete refused for ${basename(req.path)}`, err);
    }
    this.d.cf.ackDelete(req, ok);
  }

  /** Identity of the directory `dir` (the root has none), or null if it is not ours. */
  private dirIdentity(dir: string): Identity | null {
    if (this.samePath(dir, this.d.root)) return { kind: "root" };
    const info = this.d.cf.placeholderInfo(dir);
    if (!info?.isPlaceholder || !info.isDirectory) return null;
    return decodeIdentity(info.identity ?? null);
  }

  private samePath(a: string, b: string): boolean {
    return a.replace(/[\\/]+$/, "").toLowerCase() === b.replace(/[\\/]+$/, "").toLowerCase();
  }

  private inside(p: string): boolean {
    const rel = relative(this.d.root, p);
    return !!rel && !rel.startsWith("..") && !isAbsolute(rel);
  }

  private async notifyRename(req: CfRequest): Promise<void> {
    const id = decodeIdentity(req.identity);
    const target = req.targetPath ?? "";
    let ok = false;
    try {
      // Out of the drive, workspace folders, and anything unknown: refused.
      if (!id || (id.kind !== "file" && id.kind !== "folder") || !this.inside(target)) {
        this.d.cf.ackRename(req, false);
        return;
      }
      const from = this.dirIdentity(dirname(req.path));
      const to = this.dirIdentity(dirname(target));
      const fromParent = from && parentFolderOf(from);
      const toParent = to && parentFolderOf(to);
      if (!fromParent || !toParent || fromParent.w !== id.w || toParent.w !== id.w) {
        this.d.cf.ackRename(req, false);
        return;
      }
      const newName = basename(target);
      const renamed = newName !== basename(req.path);
      const moved = fromParent.folderId !== toParent.folderId;
      if (id.kind === "file") {
        if (moved) await this.d.api.moveFile(id.f, toParent.folderId, renamed ? newName : undefined);
        else if (renamed) await this.d.api.renameFile(id.f, newName);
      } else {
        if (moved) await this.d.api.moveFolder(id.d, toParent.folderId, renamed ? newName : undefined);
        else if (renamed) await this.d.api.renameFolder(id.d, newName);
      }
      ok = true;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.d.log.warn(`[drive] rename refused for ${basename(req.path)}`, err);
    }
    this.d.cf.ackRename(req, ok);
  }

  // ── local changes (from the file watcher) ──────────────────────────

  /** A path under the root changed on disk. Acts once it has settled. */
  noteLocalChange(path: string): void {
    if (!this.connected || !this.inside(path) || isScratchName(basename(path))) return;
    const old = this.pending.get(path);
    if (old) clearTimeout(old);
    this.pending.set(path, setTimeout(() => {
      this.pending.delete(path);
      void this.applyLocalChange(path).catch((err) => this.d.log.warn(`[drive] local change failed for ${basename(path)}`, err));
    }, SETTLE_MS));
  }

  /** Exported for tests: the work noteLocalChange schedules. */
  async applyLocalChange(path: string): Promise<void> {
    if (this.busy.has(path)) {
      this.noteLocalChange(path);
      return;
    }
    this.busy.add(path);
    try {
      await this.applyLocalChangeNow(path);
    } finally {
      this.busy.delete(path);
    }
  }

  private async applyLocalChangeNow(path: string): Promise<void> {
    const info = this.d.cf.placeholderInfo(path);
    if (!info) return; // gone: notifyDelete handled it

    // Explorer's "Always keep on this device" / "Free up space".
    if (info.isPlaceholder && !info.isDirectory) {
      if (info.pinned && info.partial) {
        await this.d.cf.hydrate(path);
        return;
      }
      if (info.unpinned && !info.partial && info.inSync) {
        await this.d.cf.dehydrate(path);
        return;
      }
    }

    const parentId = this.dirIdentity(dirname(path));
    const parent = parentId && parentFolderOf(parentId);
    if (!parent) {
      // Directly in the root (cannot become a workspace), or the parent is
      // itself new and not uploaded yet: try again when it is.
      if (parentId === null && this.inside(dirname(path))) this.noteLocalChange(path);
      return;
    }

    if (!info.isPlaceholder) {
      if (info.isDirectory) {
        const folderId = await this.d.api.createFolder(parent.w, parent.folderId, basename(path));
        this.d.cf.convertToPlaceholder(path, encodeIdentity({ kind: "folder", w: parent.w, d: folderId }), true);
        // Its contents were written before it had an identity: look again.
        for (const name of await this.d.fs.readdir(path)) this.noteLocalChange(join(path, name));
        return;
      }
      if (!(await this.settled(path))) {
        this.noteLocalChange(path);
        return;
      }
      const up = await this.d.api.upload(path, parent.w, parent.folderId, null, null);
      this.d.cf.convertToPlaceholder(path, encodeIdentity({ kind: "file", w: parent.w, f: up.id, v: up.current_version, s: up.size_bytes }), true);
      return;
    }

    // An edited file: a placeholder with bytes on disk that is no longer in sync.
    if (!info.isDirectory && !info.inSync && !info.partial) {
      const id = decodeIdentity(info.identity ?? null);
      if (id?.kind !== "file") return;
      if (!(await this.settled(path))) {
        this.noteLocalChange(path);
        return;
      }
      try {
        const up = await this.d.api.upload(path, parent.w, parent.folderId, id.f, id.v);
        this.d.cf.updatePlaceholder(path, {
          identity: encodeIdentity({ kind: "file", w: parent.w, f: up.id, v: up.current_version, s: up.size_bytes }),
          markInSync: true,
        });
      } catch (err) {
        if ((err as { name?: string })?.name !== "VersionConflictError" && (err as { status?: number })?.status !== 409) throw err;
        // Someone saved a newer version first. Keep this edit as its own file
        // beside it, then let the original follow the cloud again.
        const copy = await this.d.fs.tempCopy(path, conflictName(basename(path), new Date(this.now())));
        try {
          await this.d.api.upload(copy, parent.w, parent.folderId, null, null);
        } finally {
          await this.d.fs.rm(dirname(copy)).catch(() => {});
        }
        this.d.cf.updatePlaceholder(path, { dehydrate: true, markInSync: true });
        await this.refreshDir(dirname(path));
      }
    }
  }

  /** True when size and mtime held still across a short wait: the writer is done. */
  private async settled(path: string): Promise<boolean> {
    const a = await this.d.fs.stat(path);
    await new Promise((r) => setTimeout(r, 300));
    const b = await this.d.fs.stat(path);
    return !!a && !!b && a.size === b.size && a.mtimeMs === b.mtimeMs;
  }

  // ── refresh: bring opened folders up to date with dosya ───────────

  async refreshDir(dir: string): Promise<void> {
    const id = this.dirIdentity(dir);
    if (!id) return;
    const remote = await this.listing(id);
    if (!remote) return;
    const local: LocalChild[] = [];
    for (const name of await this.d.fs.readdir(dir)) {
      const info = this.d.cf.placeholderInfo(join(dir, name));
      if (!info) continue;
      local.push({
        name,
        identity: info.isPlaceholder ? info.identity ?? null : null,
        dirty: info.isPlaceholder && !info.inSync,
      });
    }
    const plan = planRefresh(remote, local);
    if (plan.create.length) this.d.cf.createPlaceholders(dir, plan.create);
    for (const u of plan.update) {
      const p = join(dir, u.name);
      const pinned = !!this.d.cf.placeholderInfo(p)?.pinned;
      this.d.cf.updatePlaceholder(p, {
        identity: u.entry.identity, size: u.entry.size, mtimeMs: u.entry.mtimeMs, markInSync: true, dehydrate: true,
      });
      if (pinned) await this.d.cf.hydrate(p);
    }
    for (const name of plan.remove) {
      const p = join(dir, name);
      // A folder gone from dosya can still hold something the user saved into
      // it here and that has not gone up yet. Never remove those: the folder
      // stays until its local changes are dealt with.
      if (this.d.cf.placeholderInfo(p)?.isDirectory && (await this.unsyncedCount(p)) > 0) {
        this.d.log.warn(`[drive] kept ${name}: gone from dosya but holds local changes`);
        continue;
      }
      await this.d.fs.rm(p);
    }
  }

  /** One pass over every opened folder, most recent first. Errors per folder are logged and skipped. */
  async refreshAll(): Promise<void> {
    for (const dir of [...this.populated]) {
      if (!this.connected) return;
      try {
        await this.refreshDir(dir);
      } catch (err) {
        if (err instanceof Error && err.message === "SESSION_EXPIRED") throw err;
        this.d.log.warn(`[drive] refresh failed for ${dir}`, err);
      }
    }
  }

  /** Items with local changes not yet in dosya (blocks turning the drive off). */
  async unsyncedCount(dir = this.d.root, limit = 1): Promise<number> {
    let n = 0;
    const stack = [dir];
    while (stack.length && n < limit) {
      const d = stack.pop()!;
      for (const name of await this.d.fs.readdir(d).catch(() => [] as string[])) {
        const p = join(d, name);
        const info = this.d.cf.placeholderInfo(p);
        if (!info) continue;
        if (!info.isPlaceholder || !info.inSync) {
          if (!isScratchName(name)) n++;
          if (n >= limit) break;
        }
        if (info.isDirectory && info.isPlaceholder) stack.push(p);
      }
    }
    return n;
  }
}
