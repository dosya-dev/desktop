/**
 * The in-process sync engine (Mac App Store, DOSYA_SYNC_IN_PROCESS=1) behind
 * a handle that loads it on first use.
 *
 * The engine module is the whole sync stack (planner, reconciler, remote
 * client, SQLite index). Startup used to `await import("./sync")` before the
 * first window, because the sync IPC handlers had to be registered before
 * the renderer could ask, and they needed an engine object. This handle is
 * that object from the first millisecond: the IPC handlers register against
 * it, the window opens at once, and the import happens on the first call
 * that needs the engine (in practice the renderer's first status request or
 * startSyncOnce).
 *
 * Until it loads: getStatus() answers an empty status without loading (the
 * resource monitor and the tray read it constantly; the real status is
 * emitted as "status-changed" once the engine is there), isRunning() reports
 * intent, and state-only calls (visibility, the resource budget) are kept and
 * replayed into the engine once it exists.
 *
 * start() loads nothing while nobody is signed in or there are no sync
 * folders, the same rule the isolated host applies before forking
 * (engineNotNeeded in sync/engine-host.ts). Signed out it reports not
 * running, so the login cookie starts it again; with no folders the first
 * call that needs the engine loads it and starts it first.
 *
 * Heap: the in-process engine shares the main process's V8 heap, so it has no
 * ceiling of its own. --max-old-space-size can only be set per process, and
 * setting it on main would cap the window plumbing too. The budget still
 * reaches it (setResourceBudget below): transfer concurrency, hash
 * concurrency, the SQLite cache and mmap and the ops-queue marks all follow
 * it, which is what bounds the engine's memory in practice.
 *
 * No electron import, so `node --test` can drive it with a fake loader.
 */
import { EventEmitter } from "events";
import type { SyncEngineHandle } from "./sync/engine-host";
import type {
  SyncConfig,
  SyncPair,
  SyncStatus,
  RemoteFolderInfo,
  ConflictPage,
  ConflictPageQuery,
  ConflictResolution,
  DosyaItemRef,
} from "./sync/types";
import type { ResourceBudget } from "./resource-budget";

const FORWARDED_EVENTS = ["status-changed", "conflict-detected", "error", "session-expired"] as const;

function emptyStatus(): SyncStatus {
  return {
    pairs: [],
    globalPaused: false,
    activeTransfers: [],
    unresolvedConflictCount: 0,
    conflictCountByPair: {},
    recentLogs: [],
    fileErrorCount: 0,
  };
}

export type EngineNotNeeded = () => Promise<"no-session" | "no-pairs" | null>;
/** Reads the sync config from disk, the same file the engine reads. */
export type ConfigReader = () => Promise<SyncConfig>;

export class LazySyncEngine extends EventEmitter implements SyncEngineHandle {
  private real: SyncEngineHandle | null = null;
  private loading: Promise<SyncEngineHandle> | null = null;
  private wantRunning = false;
  /** start() ran with no folders; the first call that loads the engine starts it. */
  private startDeferred: Promise<void> | null | true = null;
  private readonly notNeeded: EngineNotNeeded;
  /** A sleep or battery pause asked for before the engine existed; replayed once it starts. */
  private transientPauseWanted = false;
  private appVisible: boolean | null = null;
  private budget: ResourceBudget | null = null;
  private readonly loader: () => Promise<SyncEngineHandle>;
  private readonly readConfig: ConfigReader | null;

  constructor(
    loader: () => Promise<SyncEngineHandle>,
    notNeeded: EngineNotNeeded = async () => null,
    readConfig: ConfigReader | null = null,
  ) {
    super();
    this.loader = loader;
    this.notNeeded = notNeeded;
    this.readConfig = readConfig;
    // emit("error") with no listener throws in the caller; see engine-host.ts.
    this.on("error", () => {});
  }

  /** True once the engine module has loaded and been constructed. */
  get loaded(): boolean {
    return this.real !== null;
  }

  /** Load the engine (once) and replay the state kept until now. */
  load(): Promise<SyncEngineHandle> {
    if (this.real) return Promise.resolve(this.real);
    if (this.loading) return this.loading;
    const run = this.loader().then(
      (engine) => {
        this.real = engine;
        for (const name of FORWARDED_EVENTS) {
          engine.on(name as "status-changed", (arg: SyncStatus) => this.emit(name, arg));
        }
        if (this.budget) engine.setResourceBudget(this.budget);
        if (this.appVisible !== null) engine.setAppVisible(this.appVisible);
        this.emit("status-changed", engine.getStatus());
        return engine;
      },
      (err) => {
        this.loading = null;
        console.error("[sync] In-process engine failed to load:", err);
        this.emit("error", { message: "The sync engine could not be loaded." });
        throw err;
      },
    );
    this.loading = run;
    return run;
  }

  /**
   * The engine, loaded, and started first if start() was deferred for want
   * of folders. Concurrent callers share one start.
   */
  private async engine(): Promise<SyncEngineHandle> {
    const engine = await this.load();
    if (this.startDeferred === true) {
      this.startDeferred = engine.start().then(
        () => this.replayTransientPause(engine),
        (err) => {
          console.error("[sync] Deferred start failed:", err);
        },
      );
    }
    if (this.startDeferred) await this.startDeferred;
    return engine;
  }

  /** Not loaded, and loading would be wasted (signed out, or no folders). */
  private async notLoadedAndNotNeeded(): Promise<boolean> {
    if (this.real || this.loading) return false;
    try {
      return (await this.notNeeded()) !== null && !this.real && !this.loading;
    } catch {
      return false;
    }
  }

  // ── Lifecycle ─────────────────────────────────────────────────────

  async start(): Promise<void> {
    this.wantRunning = true;
    if (!this.real && !this.loading) {
      let skip: "no-session" | "no-pairs" | null = null;
      try {
        skip = await this.notNeeded();
      } catch {
        skip = null;
      }
      if (!this.wantRunning) return;
      if (skip === "no-session" && !this.real && !this.loading) {
        // Not running, so the login cookie calls start() again.
        console.log("[sync] In-process engine not loaded - waiting for sign-in");
        this.wantRunning = false;
        return;
      }
      if (skip === "no-pairs" && !this.real && !this.loading) {
        console.log("[sync] In-process engine not loaded - no sync folders yet");
        this.startDeferred = true;
        return;
      }
    }
    this.startDeferred = null;
    const engine = await this.load();
    if (!this.wantRunning) return;
    await engine.start();
    this.replayTransientPause(engine);
  }

  private replayTransientPause(engine: SyncEngineHandle): void {
    if (this.transientPauseWanted) engine.pauseAllTransient().catch(() => {});
  }

  async stop(): Promise<void> {
    this.wantRunning = false;
    if (this.startDeferred === true) this.startDeferred = null;
    // Never loaded: nothing is running, and quitting must not load it.
    if (!this.real && !this.loading) return;
    const engine = await this.load();
    if (this.wantRunning) return;
    await engine.stop();
  }

  isRunning(): boolean {
    return this.real ? this.real.isRunning() : this.wantRunning;
  }

  getStatus(): SyncStatus {
    // Read by the resource monitor and the tray all the time; it must never
    // be what loads the engine.
    if (this.real) return this.real.getStatus();
    return emptyStatus();
  }

  // ── State kept until the engine exists ────────────────────────────

  setAppVisible(visible: boolean): void {
    this.appVisible = visible;
    this.real?.setAppVisible(visible);
  }

  setResourceBudget(budget: ResourceBudget): void {
    this.budget = budget;
    this.real?.setResourceBudget(budget);
  }

  notifyNetworkOnline(): void {
    this.real?.notifyNetworkOnline();
  }

  notifySessionRefreshed(): void {
    this.real?.notifySessionRefreshed();
  }

  // ── Everything else waits for the engine ──────────────────────────

  syncNow(pairId: string): void {
    void this.notLoadedAndNotNeeded().then((skip) => {
      if (!skip) this.engine().then((e) => e.syncNow(pairId), () => {});
    });
  }

  /** The config on disk while the engine is not loaded, or null to ask the engine. */
  private async configWithoutEngine(): Promise<SyncConfig | null> {
    if (this.real || this.loading || !this.readConfig) return null;
    try {
      return await this.readConfig();
    } catch {
      return null;
    }
  }

  async listConflicts(query: ConflictPageQuery): Promise<ConflictPage> {
    // Not loaded and no folders: nothing to list, and asking would load the
    // whole sync stack just to say so (engine-host.ts does the same).
    const config = await this.configWithoutEngine();
    if (config && config.pairs.length === 0 && !this.real && !this.loading) return { conflicts: [], total: 0 };
    return (await this.engine()).listConflicts(query);
  }
  async resolveConflicts(pairIds: string[], resolution: ConflictResolution): Promise<{ queued: number }> {
    return (await this.engine()).resolveConflicts(pairIds, resolution);
  }
  async getConfig(): Promise<SyncConfig> {
    // Not loaded: the config on disk is the answer (the engine reads the
    // same file), so a Settings or Sync page visit does not load the engine.
    const config = await this.configWithoutEngine();
    if (config) return config;
    return (await this.engine()).getConfig();
  }
  async saveGlobalConfig(updates: Partial<SyncConfig>): Promise<void> {
    return (await this.engine()).saveGlobalConfig(updates);
  }
  async addPair(pair: SyncPair): Promise<void> {
    return (await this.engine()).addPair(pair);
  }
  async removePair(pairId: string): Promise<void> {
    return (await this.engine()).removePair(pairId);
  }
  async updatePair(pairId: string, updates: Partial<SyncPair>): Promise<void> {
    return (await this.engine()).updatePair(pairId, updates);
  }
  async pausePair(pairId: string): Promise<void> {
    return (await this.engine()).pausePair(pairId);
  }
  async resumePair(pairId: string): Promise<void> {
    return (await this.engine()).resumePair(pairId);
  }
  async pauseAll(): Promise<void> {
    // Tray and menu items with nothing to act on must not load the engine.
    if (await this.notLoadedAndNotNeeded()) return;
    return (await this.engine()).pauseAll();
  }
  async pauseAllFor(ms: number): Promise<void> {
    if (await this.notLoadedAndNotNeeded()) return;
    return (await this.engine()).pauseAllFor(ms);
  }
  async resumeAll(): Promise<void> {
    // Tray and menu items with nothing to act on must not load the engine.
    if (await this.notLoadedAndNotNeeded()) return;
    return (await this.engine()).resumeAll();
  }
  // Sleep and battery pauses: with no engine loaded nothing is syncing, so
  // they are kept and replayed rather than loading it.
  async pauseAllTransient(): Promise<void> {
    this.transientPauseWanted = true;
    if (!this.real) return;
    return this.real.pauseAllTransient();
  }
  async resumeAllTransient(): Promise<void> {
    this.transientPauseWanted = false;
    if (!this.real) return;
    return this.real.resumeAllTransient();
  }
  async resolveConflict(conflictId: string, resolution: "keep-local" | "keep-remote" | "keep-both"): Promise<void> {
    return (await this.engine()).resolveConflict(conflictId, resolution);
  }
  async getFolderTree(workspaceId: string): Promise<RemoteFolderInfo[]> {
    return (await this.engine()).getFolderTree(workspaceId);
  }
  async lookupRemote(absPath: string): Promise<DosyaItemRef | null> {
    return (await this.engine()).lookupRemote(absPath);
  }
  async retryFileErrors(pairId: string): Promise<void> {
    return (await this.engine()).retryFileErrors(pairId);
  }
  async clearFileErrors(pairId: string): Promise<void> {
    return (await this.engine()).clearFileErrors(pairId);
  }
  async confirmPendingDeletion(pairId: string): Promise<void> {
    return (await this.engine()).confirmPendingDeletion(pairId);
  }
  async dismissPendingDeletion(pairId: string): Promise<void> {
    return (await this.engine()).dismissPendingDeletion(pairId);
  }
}
