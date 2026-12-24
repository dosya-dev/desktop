import chokidar, { type FSWatcher } from "chokidar";
import { EventEmitter } from "events";
import { pathIgnoreTest, shouldIgnoreEntry } from "./ignore-rules";
import { FOLDS_CASE } from "./case-collisions";
import { NativeRecursiveWatcher, nativeRecursiveWatchSupported, type MissingDescription } from "./native-watcher";
import { toRelPath } from "./paths";

// The shared ignore rules live in ignore-rules.ts (electron-free so plain
// `node --test` can load them); re-exported here because the scanner and
// reconciler have always imported them from this module.
export { ignoreReason, shouldIgnoreEntry } from "./ignore-rules";

// ── Watcher ─────────────────────────────────────────────────────────

export type WatchEvent =
  | { type: "add"; path: string }
  | { type: "change"; path: string }
  | { type: "unlink"; path: string }
  | { type: "addDir"; path: string }
  | { type: "unlinkDir"; path: string };

/** Pending events before force-flushing (unbounded memory otherwise), by device tier. */
export const MAX_PENDING_EVENTS = { standard: 50_000, low: 20_000 } as const;

/**
 * What LocalWatcher needs from whatever watches the tree: chokidar's event
 * names (add/change/unlink/addDir/unlinkDir/error, plus "overflow" when events
 * were lost) and an awaitable close(). Both the chokidar watcher (Linux) and
 * NativeRecursiveWatcher (macOS, Windows) fit it.
 */
export interface WatchBackend {
  on(event: string, listener: (...args: any[]) => void): unknown;
  close(): Promise<void>;
}

export interface LocalWatcherOptions {
  /**
   * What a vanished path used to be, from the engine's index. The native
   * watcher keeps no names in memory, so this is how a deleted folder is told
   * apart from a deleted file (and its tracked files reported one by one, as
   * chokidar did).
   */
  describeMissing?: (absPath: string) => MissingDescription;
  /**
   * Chokidar (Linux) opens one inotify watch per directory. Past this many the
   * pair stops watching live and falls back to periodic rescans, the same
   * degraded mode as EMFILE, instead of eating the user's inotify budget.
   */
  maxWatchedDirs?: number;
  /**
   * Chokidar also keeps every watched name in memory. Past this many files
   * (folders included) the pair degrades the same way, whatever the folder
   * count: a flat tree of 500k files in a few folders cost hundreds of MB.
   */
  maxWatchedFiles?: number;
  /** Files the engine already tracks here; over maxWatchedFiles, chokidar is never opened. */
  trackedFiles?: number;
  /** Native backend: distinct raw paths held per burst before it reads as an overflow (rescan). */
  nativeMaxRawPaths?: number;
  /** Native backend: lstat calls in flight while a burst is resolved. */
  nativeResolveParallel?: number;
  /** Native backend: events one subtree walk may report before it reads as an overflow. */
  nativeMaxWalkEvents?: number;
  /** Pending events before a forced flush (MAX_PENDING_EVENTS by tier). */
  maxPendingEvents?: number;
  /** Force a backend (tests); otherwise native where the OS supports it. */
  backend?: "native" | "chokidar";
}

/** Watched-directory ceilings for chokidar, by device tier. */
export const MAX_WATCHED_DIRS = { standard: 20_000, low: 8_000 } as const;
/** Watched-entry ceilings for chokidar, by device tier. */
export const MAX_WATCHED_FILES = { standard: 150_000, low: 60_000 } as const;
/**
 * Native watcher (macOS, Windows), by device tier: distinct raw paths one
 * burst may hold before it is declared an overflow and the pair rescans (each
 * is a string plus a map entry, ~150 B), and lstat calls in flight while a
 * burst is resolved (each holds a libuv thread-pool slot and a Stats object).
 */
export const NATIVE_MAX_RAW_PATHS = { standard: 100_000, low: 40_000 } as const;
export const NATIVE_RESOLVE_PARALLEL = { standard: 32, low: 8 } as const;
/** Native watcher: events one subtree walk (a moved-in folder) may report, by tier. */
export const NATIVE_MAX_WALK_EVENTS = { standard: 50_000, low: 20_000 } as const;

export class LocalWatcher extends EventEmitter {
  private watcher: WatchBackend | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private maxWaitTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingEvents = new Map<string, WatchEvent>();
  /** Prevents EMFILE error from flooding the log. */
  private emfileWarned = false;
  /**
   * Set once the tree proved too large to watch (EMFILE). Live watching is
   * abandoned for this pair and the engine falls back to periodic rescans.
   * start() becomes a no-op so a later scan can't silently re-arm it.
   */
  private degraded = false;

  /** True when live watching was abandoned (tree too large). */
  isDegraded(): boolean {
    return this.degraded;
  }

  constructor(
    private localPath: string,
    private debounceMs = 1000,
    private maxWaitMs = 5000,
    private userExcludedPatterns: string[] = [],
    private options: LocalWatcherOptions = {},
  ) {
    super();
  }

  /** Which backend start() opens: one native handle per root, or chokidar. */
  backendKind(): "native" | "chokidar" {
    return this.options.backend ?? (nativeRecursiveWatchSupported() ? "native" : "chokidar");
  }

  isWatching(): boolean {
    return this.watcher !== null;
  }

  start(): void {
    if (this.watcher) return;
    // Once degraded (tree too large to watch), never re-arm - a later scan
    // calling start() must not trigger another EMFILE storm.
    if (this.degraded) return;
    this.emfileWarned = false;
    this.startWatcher();
  }

  private startWatcher(): void {
    // Known to be over the entry cap before chokidar crawls (and holds) the
    // whole tree: degrade at once.
    const fileCap = this.options.maxWatchedFiles;
    if (this.backendKind() === "chokidar" && fileCap && (this.options.trackedFiles ?? 0) > fileCap) {
      this.degrade("file-cap");
      return;
    }
    this.watcher = this.openWatcher();

    const handle = (type: WatchEvent["type"], path: string) => {
      this.pendingEvents.set(path, { type, path });
      this.scheduleBatch();
    };

    this.watcher.on("add", (p: string) => handle("add", p));
    this.watcher.on("change", (p: string) => handle("change", p));
    this.watcher.on("unlink", (p: string) => handle("unlink", p));
    this.watcher.on("addDir", (p: string) => handle("addDir", p));
    this.watcher.on("unlinkDir", (p: string) => handle("unlinkDir", p));
    // Events were lost (a kernel queue overflow, or a folder too large to
    // report entry by entry). Whatever is pending is still delivered; the
    // engine answers "overflow" with a full scan.
    this.watcher.on("overflow", () => {
      this.flush();
      this.emit("overflow", "lost");
    });
    if (this.backendKind() === "chokidar" && (this.options.maxWatchedDirs || this.options.maxWatchedFiles)) {
      this.armDirCap(this.watcher, this.options.maxWatchedDirs ?? Infinity, this.options.maxWatchedFiles ?? Infinity);
    }
    if (this.backendKind() === "chokidar") {
      // chokidar takes everything it finds while it starts as known, and that
      // is after the engine's own walk: a file saved in between was seen by
      // neither. Ask for another walk now that watching is live. After the cap
      // check above: a tree given up on is rescanned from time to time anyway.
      this.watcher.on("ready", () => {
        if (!this.degraded) this.emit("overflow", "lost");
      });
    }
    this.watcher.on("error", (errUnknown: unknown) => {
      const err = errUnknown instanceof Error ? errUnknown : new Error(String(errUnknown));
      const isEmfile =
        (err as NodeJS.ErrnoException).code === "EMFILE" ||
        (err as NodeJS.ErrnoException).code === "ENOSPC" ||
        err.message?.includes("EMFILE");

      if (isEmfile) {
        // Guard on `degraded` (which is never reset), not `emfileWarned`
        // (which stop() clears). stop() is called immediately below, so a
        // subsequent EMFILE must not re-arm the warning/degraded spam.
        this.degrade("emfile");
        return; // suppress repeated EMFILE noise
      }
      if (this.backendKind() === "native") {
        // A native handle has no per-directory limits to hit; an error means
        // its stream broke. Re-open it once things settle and ask for a full
        // scan, since events in between are lost. Repeated failures give up
        // and fall back to periodic rescans like EMFILE does.
        this.nativeErrors.push(Date.now());
        this.nativeErrors = this.nativeErrors.filter((t) => Date.now() - t < 10 * 60_000);
        console.error(`[sync] LocalWatcher: native watch error for "${this.localPath}":`, err.message);
        if (this.nativeErrors.length >= 3) {
          this.degrade("watch-errors");
          return;
        }
        const broken = this.watcher;
        void broken?.close().catch(() => {});
        if (this.watcher === broken) this.watcher = null;
        this.emit("overflow", "lost");
        this.rearmTimer = setTimeout(() => {
          this.rearmTimer = null;
          if (this.degraded || this.watcher) return;
          this.startWatcher();
          // The walk the first "overflow" asked for may have finished before
          // this re-arm: anything changed in between was seen by neither.
          // Ask once more now that watching is live again.
          if (this.watcher) this.emit("overflow", "lost");
        }, 5_000);
        return;
      }
      this.emit("error", err);
    });
  }

  private nativeErrors: number[] = [];
  private rearmTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * Abandon live watching for this tree; the engine falls back to periodic
   * rescans. `reason` says why: "emfile" (fd/inotify limits), "dir-cap"
   * (more directories than the budget allows chokidar to watch) or
   * "watch-errors" (the native stream kept failing).
   */
  private degrade(reason: "emfile" | "dir-cap" | "file-cap" | "watch-errors"): void {
    if (!this.degraded) {
      this.emfileWarned = true;
      this.degraded = true;
      // Abandon live watching for this tree. Polling would stat() every
      // path on every tick - on a 15k-directory tree that's thousands of
      // syscalls per second and murders CPU/battery. Periodic full
      // rescans (driven by the engine) are the right trade-off here:
      // a backup doesn't need sub-second change detection.
      console.warn(
        `[sync] ${reason}: "${this.localPath}" cannot be watched live. ` +
        `Switching to periodic rescans for this folder (no files are skipped).`,
      );
      // Not awaited: this handler stays synchronous on purpose. Chokidar
      // never awaits its "error" listeners, so making this one `async`
      // would just hand back a promise nothing ever looks at.
      //
      // `stop()` swallows a failed close itself (see its contract), so
      // this `.catch` is belt and braces, kept because an
      // unhandledRejection out of here would be fatal: the engine host
      // treats any of them as `process.exit(1)`.
      this.stop().catch((err) => {
        console.error(`[sync] LocalWatcher: stop() rejected after ${reason} for "${this.localPath}":`, err);
      });
      this.emit("degraded", reason);
    }
  }

  /**
   * Linux only (chokidar): count the directories chokidar watches once its
   * initial crawl is done, and every directory added after, and degrade when
   * the count passes the budget's ceiling.
   */
  private armDirCap(w: WatchBackend, cap: number, fileCap: number): void {
    let count = 0;
    let entries = 0;
    let ready = false;
    w.on("ready", () => {
      const watched = (w as unknown as FSWatcher).getWatched?.();
      count = watched ? Object.keys(watched).length : 0;
      entries = 0;
      if (watched) for (const names of Object.values(watched)) entries += names.length;
      ready = true;
      if (count > cap) this.degrade("dir-cap");
      else if (entries > fileCap) this.degrade("file-cap");
    });
    w.on("addDir", () => {
      if (!ready) return;
      if (++count > cap) this.degrade("dir-cap");
      else if (++entries > fileCap) this.degrade("file-cap");
    });
    w.on("add", () => {
      if (!ready) return;
      if (++entries > fileCap) this.degrade("file-cap");
    });
  }

  /**
   * Opens the watch backend: one native recursive handle on macOS and
   * Windows, chokidar on Linux. This is the one seam the class has:
   * `local-watcher.test.ts` subclasses and overrides it to hand back a
   * watcher whose `close()` rejects, which is the case `stop()`'s contract
   * below is about and which a real watcher will not reproduce on demand.
   */
  protected openWatcher(): WatchBackend {
    const patterns = this.userExcludedPatterns;
    if (this.backendKind() === "native") {
      const native = new NativeRecursiveWatcher(this.localPath, {
        isIgnored: (name, isDir, abs) => shouldIgnoreEntry(name, isDir, patterns, abs, false, toRelPath(this.localPath, abs)),
        describeMissing: this.options.describeMissing,
        foldsCase: FOLDS_CASE,
        maxRawPaths: this.options.nativeMaxRawPaths,
        resolveParallel: this.options.nativeResolveParallel,
        maxWalkEvents: this.options.nativeMaxWalkEvents,
      });
      native.start();
      return native;
    }
    const leftOut = pathIgnoreTest(this.localPath, patterns);
    return chokidar.watch(this.localPath, {
      ignoreInitial: true,
      // A function, not globs: chokidar 4 compares strings exactly, so globs
      // left nothing out. It asks once before it has looked (no stats) and
      // again after, and never reads a folder that is left out.
      ignored: (path, stats) => leftOut(toRelPath(this.localPath, path), stats?.isDirectory()) !== null,
      persistent: true,
      followSymlinks: false,
      // NOTE: chokidar v4 REMOVED fsevents (its only dep is readdirp), so on
      // every platform it opens one fd per directory. A big tree (a Gradle
      // cache can be ~15k dirs) exhausts the process fd limit → EMFILE.
      // We do NOT fall back to chokidar polling: that stat()s every watched
      // path each tick (~27k paths / 2s = thousands of syscalls per second),
      // which is far worse than the problem. See the EMFILE handler below.
      // awaitWriteFinish DISABLED - it allocates a stat-polling interval for
      // every file event (100K files = 100K timers + cached Stats = GBs of RAM).
      // Instead we rely on our debounce + maxWait batching in scheduleBatch().
      // The stabilityThreshold was 2s anyway which our 1-2s debounce already covers.
      depth: 50,
    });
  }

  /**
   * Closes the underlying chokidar watcher and waits for it (OBS-2):
   * chokidar v4 opens one fd per watched directory, and close() releasing
   * them is itself async. start() refuses to re-arm while `this.watcher` is
   * set, so a caller that doesn't await this before calling start() again
   * can end up holding two live fd sets for the same tree - the exact
   * condition the EMFILE handling above exists for.
   *
   * **This never rejects, and callers depend on that.** The close CAN fail -
   * the EMFILE path above is precisely where another fs call is most likely
   * to hit a resource limit too - and it used to propagate, which was worse
   * than the failure it reported in three separate ways:
   *
   *  - `this.watcher` was left set, so `start()` early-returned for the rest
   *    of the session: live watching for that pair was silently off, and
   *    `emfileWarned` stayed true so further EMFILE errors were suppressed.
   *  - every awaiting caller abandoned the rest of its own state transition.
   *    `pauseForRateLimit` never armed its resume timer (the folder never
   *    synced again); `stopPair` skipped `releaseFolderAccess()`, leaking a
   *    macOS security-scoped bookmark, and left the runtime and poller alive;
   *    `holdPendingDeletion` skipped the `emitStatus()` that puts the
   *    mass-deletion prompt on screen.
   *  - in `runInitialScan` the await sits inside a try whose catch handles
   *    only SESSION_EXPIRED and rate limits, so a rejection fell THROUGH to
   *    `rt.syncing = true` and ran a full scan-and-upload against a folder
   *    the server had just said was no longer synced.
   *
   * None of those is an acceptable price for reporting a failed close, so the
   * error is logged whole (its `code`/`syscall` are the diagnostic) and the
   * state is reset either way. If the fds really did not come back, they were
   * not coming back whichever way this returned.
   */
  async stop(): Promise<void> {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    if (this.maxWaitTimer) clearTimeout(this.maxWaitTimer);
    if (this.rearmTimer) clearTimeout(this.rearmTimer);
    this.rearmTimer = null;
    try {
      await this.watcher?.close();
    } catch (err) {
      console.error(`[sync] LocalWatcher: close failed for "${this.localPath}":`, err);
    } finally {
      this.watcher = null;
      this.pendingEvents.clear();
      this.emfileWarned = false;
    }
  }

  private flush(): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    if (this.maxWaitTimer) clearTimeout(this.maxWaitTimer);
    this.debounceTimer = null;
    this.maxWaitTimer = null;

    const events = Array.from(this.pendingEvents.values());
    this.pendingEvents.clear();
    if (events.length > 0) {
      this.emit("batch", events);
    }
  }

  private scheduleBatch(): void {
    // Force-flush if pending events exceed the cap to prevent unbounded memory growth
    if (this.pendingEvents.size >= (this.options.maxPendingEvents ?? MAX_PENDING_EVENTS.standard)) {
      // The batch is still complete, but a burst this size is better served
      // by one full scan than by planning 50,000 paths one by one, so the
      // engine is told (two-way rescans; push modes just take the batch).
      this.flush();
      this.emit("overflow", "cap");
      return;
    }

    // Reset debounce timer on every new event
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => this.flush(), this.debounceMs);

    // Max-wait timer: flush after maxWaitMs regardless of new events.
    // Only set once per batch - don't reset on every event.
    if (!this.maxWaitTimer) {
      this.maxWaitTimer = setTimeout(() => this.flush(), this.maxWaitMs);
    }
  }
}
