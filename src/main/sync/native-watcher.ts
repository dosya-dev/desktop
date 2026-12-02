import { EventEmitter } from "events";
import { realpath as realpathCb, watch as fsWatch, type FSWatcher as NodeFSWatcher } from "fs";
import { lstat, readdir } from "fs/promises";
import { basename, dirname, join, sep } from "path";

/**
 * One recursive fs.watch handle per sync root (FSEvents on macOS,
 * ReadDirectoryChangesW on Windows), translated into the event vocabulary
 * LocalWatcher has always spoken: add / change / unlink / addDir / unlinkDir.
 *
 * Why not chokidar here: chokidar 4 opens one fs.watch per DIRECTORY and keeps
 * every name it has seen in memory, so a 30,000-folder tree costs 30,000
 * handles and a few hundred MB of strings. The OS already watches a whole tree
 * with one handle on these two platforms; Node exposes it as
 * `fs.watch(root, { recursive: true })` (Electron 43 bundles Node 24).
 *
 * What the OS gives is thin: an event type ("rename" or "change") and a
 * filename relative to the root, sometimes null when the kernel queue
 * overflowed. Everything else is reconstructed here:
 *
 *  - The kind of change comes from lstat-ing the path after a short coalescing
 *    window. Present and a directory: addDir (and its contents are walked, as
 *    chokidar did for a folder moved in). Present and a file: add or change.
 *    Absent: unlink, or unlinkDir plus one unlink per tracked file under it
 *    when the engine's index says the path was a folder (`describeMissing`),
 *    because nothing in memory remembers what used to be there.
 *  - Case-only renames on a case-insensitive disk report both spellings, and
 *    lstat finds a file under either. The OS's realpath of the path (the
 *    parent's listing only as a fallback) decides which spelling really
 *    exists; the other one is reported as gone.
 *  - FSEvents can report names in NFD while the disk keeps NFC (or the other
 *    way round). The spelling reported is the one the directory listing holds,
 *    which is what the scanner sees and what toRelPath normalizes.
 *  - A null filename (the kernel dropped events) or an error is reported as
 *    "overflow": the engine answers it with a full scan, since there is no
 *    way to know what was missed.
 *
 * No electron imports, and the fs entry points are injectable, so the mapping
 * is unit-testable without a real FSEvents stream.
 */

export type MissingDescription =
  | { kind: "file" }
  | { kind: "dir"; files: string[]; dirs: string[] }
  | { kind: "unknown" };

export interface NativeWatcherOptions {
  /** True when an entry must not be reported (the shared ignore rules). */
  isIgnored: (name: string, isDirectory: boolean, absPath: string) => boolean;
  /**
   * What a path that no longer exists used to be, from the engine's index.
   * Paths are absolute. Without it every missing path reads as a file.
   */
  describeMissing?: (absPath: string) => MissingDescription;
  /** Milliseconds raw events are collected before they are resolved. */
  coalesceMs?: number;
  /** Folds case: the listing check for case-only renames applies. */
  foldsCase?: boolean;
  /** Most events one walk of a folder that appeared may produce. */
  maxWalkEvents?: number;
  /** Most distinct raw paths held before the burst is declared an overflow. */
  maxRawPaths?: number;
  /** lstat calls in flight while a burst is resolved (from the device tier). */
  resolveParallel?: number;
  /** Injectable for tests. */
  watchFn?: (root: string, listener: (type: string, filename: string | Buffer | null) => void) => WatchHandle;
  lstatFn?: (p: string) => Promise<{ isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean }>;
  readdirFn?: (p: string) => Promise<{ name: string; isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean }[]>;
  /**
   * The on-disk spelling of a path (fs.realpath.native by default; with an
   * injected readdirFn and no realpathFn, the listing is used instead).
   */
  realpathFn?: (p: string) => Promise<string>;
}

/** fs.realpath.native as a promise: the OS's own spelling of every segment. */
function nativeRealpath(p: string): Promise<string> {
  return new Promise((resolve, reject) => {
    realpathCb.native(p, (err, out) => (err ? reject(err) : resolve(String(out))));
  });
}

export interface WatchHandle {
  on(event: "error", fn: (err: Error) => void): unknown;
  close(): void;
}

const DEFAULT_COALESCE_MS = 75;
const DEFAULT_MAX_WALK_EVENTS = 50_000;
const DEFAULT_MAX_RAW_PATHS = 100_000;
/** lstat calls in flight while a burst is resolved, when the caller gives none. */
const DEFAULT_RESOLVE_PARALLEL = 32;

function defaultWatch(root: string, listener: (type: string, filename: string | Buffer | null) => void): WatchHandle {
  const w: NodeFSWatcher = fsWatch(root, { recursive: true, persistent: true }, listener);
  return w;
}

/** True where Node's recursive fs.watch is a native, one-handle-per-tree watch. */
export function nativeRecursiveWatchSupported(platform: string = process.platform): boolean {
  return platform === "darwin" || platform === "win32";
}

export class NativeRecursiveWatcher extends EventEmitter {
  private handle: WatchHandle | null = null;
  /** Raw relative paths seen in the current window; true once any was a rename. */
  private raw = new Map<string, boolean>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private flushing: Promise<void> | null = null;
  private closed = false;
  private readonly root: string;
  private readonly opts: NativeWatcherOptions;

  constructor(root: string, opts: NativeWatcherOptions) {
    super();
    this.root = root;
    this.opts = opts;
  }

  start(): void {
    if (this.handle || this.closed) return;
    const watchFn = this.opts.watchFn ?? defaultWatch;
    const handle = watchFn(this.root, (type, filename) => this.onRaw(type, filename));
    handle.on("error", (err: Error) => this.emit("error", err));
    this.handle = handle;
  }

  /** Mirrors chokidar's close(): resolves once nothing more will be emitted. */
  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.raw.clear();
    const h = this.handle;
    this.handle = null;
    h?.close();
    // A burst being resolved finishes quietly: emit() checks `closed`.
    await this.flushing?.catch(() => {});
  }

  /** Test seam: resolve whatever has been collected now. */
  async flushNow(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.flush();
  }

  private onRaw(type: string, filename: string | Buffer | null): void {
    if (this.closed) return;
    if (filename === null || filename === undefined) {
      // The kernel queue overflowed (FSEvents kFSEventStreamEventFlagMustScanSubDirs,
      // ReadDirectoryChangesW buffer overflow): events were lost.
      this.raw.clear();
      this.emitSafe("overflow");
      return;
    }
    const name = typeof filename === "string" ? filename : filename.toString("utf8");
    const rel = name.split(sep).join("/").replace(/^\/+|\/+$/g, "");
    if (rel === "") return;
    const wasRename = this.raw.get(rel) === true;
    this.raw.set(rel, wasRename || type === "rename");
    if (this.raw.size > (this.opts.maxRawPaths ?? DEFAULT_MAX_RAW_PATHS)) {
      this.raw.clear();
      this.emitSafe("overflow");
      return;
    }
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.flush();
      }, this.opts.coalesceMs ?? DEFAULT_COALESCE_MS);
    }
  }

  private emitSafe(event: string, ...args: unknown[]): void {
    if (!this.closed) this.emit(event, ...args);
  }

  private async flush(): Promise<void> {
    // One burst at a time, in arrival order: a later burst waits for this one.
    while (this.flushing) await this.flushing.catch(() => {});
    if (this.raw.size === 0 || this.closed) return;
    const burst = [...this.raw];
    this.raw.clear();
    const run = this.resolveBurst(burst).catch((err) => {
      this.emitSafe("error", err instanceof Error ? err : new Error(String(err)));
    });
    this.flushing = run;
    try {
      await run;
    } finally {
      if (this.flushing === run) this.flushing = null;
    }
  }

  private async resolveBurst(burst: [string, boolean][]): Promise<void> {
    const listings = new Map<string, Promise<Set<string> | null>>();
    const parallel = Math.max(1, Math.floor(this.opts.resolveParallel ?? DEFAULT_RESOLVE_PARALLEL) || 1);
    for (let i = 0; i < burst.length; i += parallel) {
      const slice = burst.slice(i, i + parallel);
      const resolved = await Promise.all(slice.map(([rel, rename]) => this.resolveOne(rel, rename, listings)));
      for (const events of resolved) {
        for (const [type, abs] of events) {
          if (type === "walk") await this.walk(abs);
          else this.emitSafe(type, abs);
        }
        if (this.closed) return;
      }
    }
  }

  /** The names in a directory, NFC-normalized, cached for one burst. */
  private listing(dir: string, cache: Map<string, Promise<Set<string> | null>>): Promise<Set<string> | null> {
    let p = cache.get(dir);
    if (!p) {
      const rd = this.opts.readdirFn ?? ((d: string) => readdir(d, { withFileTypes: true }));
      p = rd(dir).then(
        (entries) => new Set(entries.map((e) => e.name)),
        () => null,
      );
      cache.set(dir, p);
    }
    return p;
  }

  /**
   * The spelling of `abs` that the directory actually holds, or null when only
   * a case variant of it exists (the other half of a case-only rename).
   */
  private async onDiskSpelling(abs: string, cache: Map<string, Promise<Set<string> | null>>): Promise<string | null> {
    const dir = dirname(abs);
    const name = basename(abs);
    // One realpath per path, not a listing of its parent per burst: a folder
    // filling up with files was re-listed whole on every burst (21.8M names
    // read for 100k files arriving in one folder). The OS answers with the
    // stored spelling of the leaf; only an answer that is not a spelling of
    // the same name (a symlinked leaf) falls back to the listing.
    const rp = this.opts.realpathFn ?? (this.opts.readdirFn ? null : nativeRealpath);
    if (rp) {
      const real = await rp(abs).then((r) => basename(r), () => null);
      if (real !== null) {
        if (real === name) return abs;
        const fold = (n: string): string => n.normalize("NFC").toLowerCase();
        if (real.normalize("NFC") === name.normalize("NFC")) return join(dir, real);
        if (fold(real) === fold(name)) return null; // only another case spelling exists
      }
    }
    const names = await this.listing(dir, cache);
    if (!names) return abs; // unreadable listing: trust lstat
    if (names.has(name)) return abs;
    const nfc = name.normalize("NFC");
    for (const candidate of names) {
      if (candidate.normalize("NFC") === nfc) return join(dir, candidate);
    }
    return null;
  }

  private ancestorIgnored(rel: string): boolean {
    const segs = rel.split("/");
    let abs = this.root;
    for (let i = 0; i < segs.length - 1; i++) {
      abs = join(abs, segs[i]);
      if (this.opts.isIgnored(segs[i], true, abs)) return true;
    }
    return false;
  }

  private async resolveOne(
    rel: string,
    rename: boolean,
    cache: Map<string, Promise<Set<string> | null>>,
  ): Promise<[string, string][]> {
    if (this.ancestorIgnored(rel)) return [];
    let abs = join(this.root, rel);
    const ls = this.opts.lstatFn ?? lstat;
    let st: Awaited<ReturnType<NonNullable<NativeWatcherOptions["lstatFn"]>>> | null = null;
    let code: string | undefined;
    try {
      st = await ls(abs);
    } catch (err) {
      code = (err as NodeJS.ErrnoException).code;
    }

    if (st && (this.opts.foldsCase ?? false)) {
      const spelled = await this.onDiskSpelling(abs, cache);
      if (spelled === null) st = null; // only another spelling exists now
      else abs = spelled;
    } else if (st && abs.normalize("NFC") !== abs) {
      const spelled = await this.onDiskSpelling(abs, cache);
      if (spelled) abs = spelled;
    }

    if (st) {
      const name = basename(abs);
      // A symlink is never synced (the scanner skips it, and following one
      // can reach outside the root): no event, as if it were ignored.
      if (st.isSymbolicLink()) return [];
      if (st.isDirectory()) {
        if (this.opts.isIgnored(name, true, abs)) return [];
        // A directory "change" is metadata (a child came or went, which has
        // its own event). A rename means it appeared: report it and walk it,
        // because the OS reports a moved-in tree by its top folder only.
        return rename ? [["addDir", abs], ["walk", abs]] : [];
      }
      if (this.opts.isIgnored(name, false, abs)) return [];
      return [[rename ? "add" : "change", abs]];
    }

    if (code !== undefined && code !== "ENOENT" && code !== "ENOTDIR") {
      // Unreadable is not absent (permission flip, AV lock): report nothing
      // rather than a deletion. The next scan sees the truth.
      return [];
    }

    const missing = this.opts.describeMissing?.(abs) ?? { kind: "unknown" as const };
    if (missing.kind === "unknown" && rel === basename(this.root)) {
      // FSEvents reports the watched root itself by its basename.
      return [];
    }
    if (missing.kind === "dir") {
      if (this.opts.isIgnored(basename(abs), true, abs)) return [];
      const out: [string, string][] = [];
      for (const f of missing.files) out.push(["unlink", f]);
      // Deepest first, as chokidar tore a tree down.
      const dirs = [...missing.dirs].sort((a, b) => b.length - a.length);
      for (const d of dirs) out.push(["unlinkDir", d]);
      out.push(["unlinkDir", abs]);
      return out;
    }
    if (this.opts.isIgnored(basename(abs), false, abs)) return [];
    return [["unlink", abs]];
  }

  /** Report a folder that appeared, the way chokidar did: every entry under it. */
  private async walk(top: string): Promise<void> {
    const rd = this.opts.readdirFn ?? ((d: string) => readdir(d, { withFileTypes: true }));
    const limit = this.opts.maxWalkEvents ?? DEFAULT_MAX_WALK_EVENTS;
    let emitted = 0;
    const stack = [top];
    while (stack.length > 0) {
      if (this.closed) return;
      const dir = stack.pop()!;
      let entries;
      try {
        entries = await rd(dir);
      } catch {
        continue; // gone again, or unreadable: the next scan decides
      }
      for (const e of entries) {
        const abs = join(dir, e.name);
        const isDir = e.isDirectory();
        if (this.opts.isIgnored(e.name, isDir, abs)) continue;
        if (++emitted > limit) {
          // Too large to report entry by entry: one full scan instead.
          this.emitSafe("overflow");
          return;
        }
        if (isDir) {
          this.emitSafe("addDir", abs);
          stack.push(abs);
        } else if (e.isFile()) { // symlinks are skipped, as the scanner skips them
          this.emitSafe("add", abs);
        }
      }
    }
  }
}
