import { EventEmitter } from "events";
import { utilityProcess, app, type UtilityProcess } from "electron";
import { loadConfig } from "./config-file";
import { createElectronEnv } from "./electron-env";
import { mergeStatusPairs } from "./status-merge";
import {
  HEALTHY_AFTER_MS,
  OOM_DECAY_AFTER_MS,
  EngineSupervisor,
  AutoRetryGate,
  ManualRetryGate,
  AUTO_RETRY_REARM_AFTER_MS,
  ENGINE_READY_TIMEOUT_MS,
  answerWhileRestarting,
} from "./restart-policy";
import { engineStartedFromReply } from "./engine-start-reply";
import {
  isChildToParent,
  errorText,
  type ChildToParent,
  type EngineRpcMethod,
  type HostMethod,
} from "./engine-protocol";
import type { SyncConfig, SyncPair, SyncStatus, SyncConflict, RemoteFolderInfo, ConflictPage, ConflictPageQuery, ConflictResolution, DosyaItemRef } from "./types";
import { pinBelowCritical, type ResourceBudget } from "../resource-budget";
import { engineExecArgv } from "../resource-monitor-core";
import { PARKED_MESSAGE, OOM_PARKED_MESSAGE } from "../engine-parked";

/**
 * The slice of SyncEngine the main process actually consumes.
 *
 * SyncEngine satisfies this structurally, which is what lets
 * DOSYA_SYNC_IN_PROCESS=1 swap the isolated engine for the in-process one with
 * no other change at any call site.
 */
export interface SyncEngineHandle {
  on(event: "status-changed", cb: (s: SyncStatus) => void): this | void;
  on(event: "conflict-detected", cb: (c: SyncConflict) => void): this | void;
  on(event: "error", cb: (e: unknown) => void): this | void;
  /** The engine saw a 401; main forwards it so the renderer can sign out. */
  on(event: "session-expired", cb: () => void): this | void;
  /** A new engine process was forked (isolated engine only). */
  on(event: "forked", cb: () => void): this | void;
  start(): Promise<void>;
  stop(): Promise<void>;
  isRunning(): boolean;
  getStatus(): SyncStatus;
  listConflicts(query: ConflictPageQuery): Promise<ConflictPage>;
  resolveConflicts(pairIds: string[], resolution: ConflictResolution): Promise<{ queued: number }>;
  getConfig(): Promise<SyncConfig>;
  saveGlobalConfig(updates: Partial<SyncConfig>): Promise<void>;
  addPair(pair: SyncPair): Promise<void>;
  removePair(pairId: string): Promise<void>;
  updatePair(pairId: string, updates: Partial<SyncPair>): Promise<void>;
  pausePair(pairId: string): Promise<void>;
  resumePair(pairId: string): Promise<void>;
  pauseAll(): Promise<void>;
  pauseAllFor(ms: number): Promise<void>;
  resumeAll(): Promise<void>;
  pauseAllTransient(): Promise<void>;
  resumeAllTransient(): Promise<void>;
  syncNow(pairId: string): void;
  resolveConflict(conflictId: string, resolution: "keep-local" | "keep-remote" | "keep-both"): Promise<void>;
  setAppVisible(visible: boolean): void;
  notifyNetworkOnline(): void;
  notifySessionRefreshed(): void;
  getFolderTree(workspaceId: string): Promise<RemoteFolderInfo[]>;
  lookupRemote(absPath: string): Promise<DosyaItemRef | null>;
  retryFileErrors(pairId: string): Promise<void>;
  clearFileErrors(pairId: string): Promise<void>;
  confirmPendingDeletion(pairId: string): Promise<void>;
  dismissPendingDeletion(pairId: string): Promise<void>;
  setResourceBudget(budget: ResourceBudget): void;
  /**
   * Un-park a parked engine and start it again, both restart ladders reset
   * (isolated engine only; the in-process one never parks).
   */
  restartEngine?(): Promise<void>;
  /** The machine woke from sleep: a parked engine gets one automatic retry. */
  retryAfterWake?(): void;
}

const EMPTY_STATUS: SyncStatus = {
  pairs: [],
  globalPaused: false,
  activeTransfers: [],
  unresolvedConflictCount: 0,
  conflictCountByPair: {},
  recentLogs: [],
  fileErrorCount: 0,
};

/** How long an RPC may sit unanswered before we give the caller an error. */
const RPC_TIMEOUT_MS = 120_000;

/** The engine's name in app.getAppMetrics() and child-process-gone. */
const ENGINE_SERVICE_NAME = "dosya-sync-engine";

/**
 * How long an exit waits for Electron's child-process-gone, which carries the
 * reason (out of memory or not). The two events come from different places
 * and their order is not guaranteed.
 */
const EXIT_REASON_GRACE_MS = 200;

/**
 * Supervises the sync engine running in a utilityProcess, and presents it to
 * the rest of the main process as if it were still local.
 *
 * Why this exists: before Phase 6 an engine crash took the whole app with it,
 * because the engine ran in the main process - the 2026-08-20 stress test lost
 * the window along with the sync. Now a crash costs a re-fork and sync resumes
 * from the persistent ops queue, which is exactly what that queue was built
 * for.
 *
 * Three things here are worth understanding before changing them:
 *
 * 1. `getStatus()` and `isRunning()` are SYNCHRONOUS, served
 *    from state the child pushes. Callers rely on that: main's power-monitor
 *    handler reads `getStatus().globalPaused` inline, and the tray reads it
 *    while building a menu. Turning them into promises would ripple through
 *    both for no benefit, since the child already emits on every change.
 *
 * 2. Before the child reports in, status is synthesized from config on disk via
 *    the same `mergeStatusPairs` the engine uses. Without it the Sync page
 *    would show "No sync folders yet" for the second the fork takes, which is
 *    the exact split-brain symptom the stress-test fixes removed.
 *
 * 3. Every pending RPC is rejected when the child exits. A promise that never
 *    settles hangs its `ipcMain.handle` forever and the renderer's button
 *    spins for the rest of the session - a far worse failure than an error
 *    toast.
 */
export class SyncEngineHost extends EventEmitter implements SyncEngineHandle {
  private child: UtilityProcess | null = null;
  private nextRpcId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  /** Both restart ladders, fork generations and the out-of-memory evidence (restart-policy.ts). */
  private supervisor = new EngineSupervisor();
  /** When a parked engine may retry on its own (wake from sleep, six calm hours). */
  private autoRetry = new AutoRetryGate();
  /** "Try again" acts only when there is something to retry, at most every 10 s. */
  private manualRetry = new ManualRetryGate();
  private calmRetryTimer: NodeJS.Timeout | null = null;
  /** Re-arms the automatic retries after six hours of continuous uptime. */
  private rearmTimer: NodeJS.Timeout | null = null;
  /** The running engine is pinned to the critical budget for its whole life. */
  private pinnedProcess = false;
  /** Set between an exit and its restart decision; spawn() waits on it. */
  private exitSettling: Promise<void> | null = null;
  /** A delayed restart is pending; RPCs must not fork the engine early. */
  private restartTimer: NodeJS.Timeout | null = null;
  private oomDecayTimer: NodeJS.Timeout | null = null;
  /** Why the engine is parked, once it is. */
  private parkedMessage = PARKED_MESSAGE;
  /** The same provider the in-process engine would have used for itself. */
  private env = createElectronEnv();

  /** Last status pushed by the child. Null until it reports in. */
  private lastStatus: SyncStatus | null = null;
  /** Config read from disk, so status can be synthesized before the child is up. */
  private configSnapshot: SyncConfig | null = null;

  private running = false;
  private wantRunning = false;
  private parked = false;
  private readyPromise: Promise<void> | null = null;
  private healthyTimer: NodeJS.Timeout | null = null;
  private appVisible = true;
  /** Last budget from the resource monitor; replayed into every new engine process. */
  private budget: ResourceBudget | null = null;
  /** The heap ceiling the running engine was forked with, for the exit log. */
  private lastForkHeapMB: number | null = null;
  /** The first config read from disk; start() waits on it to decide whether to fork. */
  private snapshotReady: Promise<void>;
  /**
   * start() ran while signed in but with no sync folders, so no engine was
   * forked. The first call that needs the engine forks it and starts it
   * before running (see runDeferredStart).
   */
  private startDeferred = false;
  private deferredStart: Promise<void> | null = null;
  /** A transient pause (sleep, battery) asked for while no engine existed. */
  private transientPauseWanted = false;

  constructor(
    private apiBase: string,
    private enginePath: string,
  ) {
    super();
    // EventEmitter THROWS on emit("error") when nothing is listening, and the
    // throw lands in the main process. Since this class emits "error" from the
    // child's exit path, an error arriving before registerSyncIpcHandlers has
    // attached its listener would crash the app - precisely the failure this
    // whole layer exists to prevent. A permanent no-op subscriber makes that
    // impossible; the real listeners still get their event.
    this.on("error", () => {});

    // The utility process's exit event carries only a code. Electron says
    // WHY on the app-wide event, which is the only place an out-of-memory
    // kill against the heap ceiling is named as such.
    app.on("child-process-gone", (_e, details) => {
      if (details.type !== "Utility" || details.name !== ENGINE_SERVICE_NAME) return;
      const current = this.supervisor.childGone({ reason: details.reason, exitCode: details.exitCode }, Date.now());
      console.error(
        `[sync-engine] process gone: reason=${details.reason} exitCode=${details.exitCode}${current ? "" : " (an earlier engine process)"}`,
      );
    });

    // Read config eagerly so the very first getStatus() - which the renderer
    // fires the moment the Sync page mounts - already knows the pairs.
    this.snapshotReady = this.refreshConfigSnapshot();
  }

  /**
   * Why forking the engine right now would be wasted, or null when it is
   * needed. An idle engine still costs a process, its SQLite index and its
   * timers, so with nobody signed in or nothing to sync it is not forked at
   * all. Unknown config forks, as before.
   */
  private async forkNotNeeded(): Promise<"no-session" | "no-pairs" | null> {
    await this.snapshotReady;
    if (!this.configSnapshot) return null;
    let signedIn = true;
    try {
      signedIn = (await this.env.getSessionCookies()).some((c) => c.value);
    } catch {
      signedIn = true;
    }
    if (!signedIn) return "no-session";
    if (this.configSnapshot.pairs.length === 0) return "no-pairs";
    return null;
  }

  /**
   * Start an engine that start() deferred, before the call that needed it.
   * Concurrent callers share one start, so none of them reaches the child
   * ahead of it.
   */
  private runDeferredStart(): Promise<void> {
    if (!this.startDeferred) return this.deferredStart ?? Promise.resolve();
    this.startDeferred = false;
    const run = this.rawRpc("start", [])
      .then((reply) => {
        if (this.wantRunning) this.running = engineStartedFromReply(reply);
        this.replayTransientPause();
      })
      .catch((err) => {
        console.error("[sync-engine] deferred start failed:", errorText(err));
      })
      .finally(() => {
        if (this.deferredStart === run) this.deferredStart = null;
      });
    this.deferredStart = run;
    return run;
  }

  /**
   * A sleep or battery pause asked for before this engine existed (or before
   * it restarted) still applies once it has started.
   */
  private replayTransientPause(): void {
    if (this.transientPauseWanted && this.child) this.send("pauseAllTransient", []);
  }

  private async refreshConfigSnapshot(): Promise<void> {
    try {
      this.configSnapshot = await loadConfig();
    } catch {
      // A config we cannot read is not fatal here: the child owns config and
      // will report the real state once it is up. Synthesized status simply
      // stays empty until then.
    }
  }

  // ── Process lifecycle ──────────────────────────────────────────────

  /** The budget the engine should run on: the monitor's, capped while pinned. */
  private effectiveBudget(): ResourceBudget | null {
    if (!this.budget) return null;
    return this.pinnedProcess ? pinBelowCritical(this.budget) : this.budget;
  }

  private spawn(): Promise<void> {
    if (this.readyPromise) return this.readyPromise;
    // An exit is still waiting to learn whether it was out of memory; the
    // fork must not start before that decides the budget (or parks).
    if (this.exitSettling) {
      return this.exitSettling.then(() => {
        if (this.parked) throw new Error(this.parkedMessage);
        return this.spawn();
      });
    }

    // Pinned whenever an out-of-memory exit is still on the count, whatever
    // led to this fork: a crash restart, a stop and start, a sign-out and in.
    const { gen, pinned } = this.supervisor.fork();
    this.pinnedProcess = pinned;
    const isCurrent = (): boolean => this.supervisor.isCurrent(gen);

    this.readyPromise = new Promise<void>((resolve, reject) => {
      let settled = false;
      let readyTimer: NodeJS.Timeout | null = null;
      const clearReadyTimer = (): void => {
        if (readyTimer) clearTimeout(readyTimer);
        readyTimer = null;
      };
      // The heap ceiling is fixed per device tier (resource-budget.ts) and can
      // only be set here, at fork. An engine that outgrows it dies with an
      // out-of-memory exit, which has its own ladder (OomLadder): respawned
      // on the critical budget, then with growing waits, then parked.
      const budget = this.effectiveBudget();
      const execArgv = engineExecArgv(budget);
      this.lastForkHeapMB = execArgv.length ? budget!.engineHeapMB : null;
      if (this.pinnedProcess) console.log("[sync-engine] forking on the critical budget after running out of memory");
      const child = utilityProcess.fork(this.enginePath, [], {
        serviceName: ENGINE_SERVICE_NAME,
        stdio: "pipe",
        ...(execArgv.length ? { execArgv } : {}),
      });
      this.child = child;

      // Keep engine logs in the same file the rest of the app writes to.
      // file-logger.ts mirrors console, NOT the raw streams, so these have to
      // go through console or the engine's output would vanish from main.log -
      // which is the one artifact a crash investigation actually has.
      child.stdout?.on("data", (b: Buffer) => console.log(`[sync-engine] ${String(b).trimEnd()}`));
      child.stderr?.on("data", (b: Buffer) => {
        const text = String(b);
        this.supervisor.stderrData(gen, text, Date.now());
        console.error(`[sync-engine] ${text.trimEnd()}`);
      });

      child.on("message", (msg: unknown) => {
        // A message from an engine process that has since been replaced.
        if (!isCurrent()) return;
        if (!isChildToParent(msg)) return; // untrusted input: drop, never throw
        if (msg.t === "ready" && !settled) {
          settled = true;
          clearReadyTimer();
          this.supervisor.ready(gen);
          this.onChildReady(gen);
          resolve();
          return;
        }
        this.handleChildMessage(msg);
      });

      child.on("exit", (code) => {
        clearReadyTimer();
        const rejectStartup = settled ? null : reject;
        settled = true;
        const verdict = this.supervisor.childExit(gen, Date.now(), code);
        if (verdict === "settle") {
          this.onChildExit(code, rejectStartup);
          return;
        }
        // Stopped on purpose, or an older process exiting late: the current
        // engine (if any) is not touched.
        if (verdict === "stopped" && isCurrent() && this.child === child) {
          this.child = null;
          this.readyPromise = null;
          this.clearUptimeTimers();
          this.running = false;
        }
        rejectStartup?.(new Error("The sync engine stopped before it could answer."));
      });

      // An engine that hangs before "ready" would hold every start() and
      // stop() queued behind this promise forever. Killed, its exit goes
      // through the crash ladder like any other.
      readyTimer = setTimeout(() => {
        readyTimer = null;
        if (settled || this.child !== child || !this.supervisor.readyTimedOut(gen)) return;
        console.error(`[sync-engine] no ready after ${ENGINE_READY_TIMEOUT_MS / 1000} s; killing it`);
        child.kill();
      }, ENGINE_READY_TIMEOUT_MS);
      readyTimer.unref?.();

      child.postMessage({
        t: "init",
        apiBase: this.apiBase,
        userDataDir: app.getPath("userData"),
        isDev: !app.isPackaged,
        budget: budget ?? undefined,
      });
      this.emit("forked");
    });
    // A startup that fails with nobody waiting must not become an unhandled
    // rejection in the main process; real waiters still see it.
    this.readyPromise.catch(() => {});

    return this.readyPromise;
  }

  private clearUptimeTimers(): void {
    if (this.healthyTimer) {
      clearTimeout(this.healthyTimer);
      this.healthyTimer = null;
    }
    if (this.oomDecayTimer) {
      clearInterval(this.oomDecayTimer);
      this.oomDecayTimer = null;
    }
    if (this.rearmTimer) {
      clearTimeout(this.rearmTimer);
      this.rearmTimer = null;
    }
  }

  private onChildReady(gen: number): void {
    // Re-apply the state the previous instance had, so a restart is invisible.
    if (!this.appVisible) this.post({ t: "rpc", id: this.nextRpcId++, method: "setAppVisible", args: [false] });
    this.clearUptimeTimers();
    this.healthyTimer = setTimeout(() => {
      this.healthyTimer = null;
      this.supervisor.healthyMinute(gen, Date.now());
    }, HEALTHY_AFTER_MS);
    this.healthyTimer.unref?.();
    // The automatic retries come back only after six hours of continuous
    // uptime: one healthy minute after a wake retry proves nothing about an
    // engine that runs out of memory an hour in.
    this.rearmTimer = setTimeout(() => {
      this.rearmTimer = null;
      if (this.supervisor.isCurrent(gen)) this.autoRetry.uptime(AUTO_RETRY_REARM_AFTER_MS);
    }, AUTO_RETRY_REARM_AFTER_MS);
    this.rearmTimer.unref?.();
    // Out-of-memory exits are forgiven one per six hours of uptime, never
    // all at once (restart-policy.ts).
    if (this.supervisor.oom.ooms > 0) {
      this.oomDecayTimer = setInterval(() => {
        this.supervisor.healthyPeriod(gen);
        if (this.supervisor.oom.ooms === 0 && this.oomDecayTimer) {
          clearInterval(this.oomDecayTimer);
          this.oomDecayTimer = null;
        }
      }, OOM_DECAY_AFTER_MS);
      this.oomDecayTimer.unref?.();
    }
  }

  /** Stop until someone (or an automatic retry) tries again, and show why. */
  private park(message: string, rejectStartup: ((e: Error) => void) | null): void {
    this.parked = true;
    this.parkedMessage = message;
    this.running = false;
    this.autoRetry.parked(Date.now());
    this.armCalmRetry();
    // The last pushed status came from the engine that died; without
    // clearing it the pairs would keep showing their old state instead of
    // the reason sync stopped.
    this.lastStatus = null;
    this.emit("error", { message });
    this.emit("status-changed", this.getStatus());
    rejectStartup?.(new Error(message));
  }

  private onChildExit(code: number, rejectStartup: ((e: Error) => void) | null): void {
    this.child = null;
    this.readyPromise = null;
    this.clearUptimeTimers();
    this.rejectStranded();

    // Whether this was an out-of-memory death may only be known once
    // child-process-gone arrives, so the decision waits a moment for it.
    this.exitSettling = new Promise<void>((resolve) => {
      setTimeout(() => {
        this.exitSettling = null;
        this.decideAfterCrash(code, rejectStartup);
        resolve();
      }, EXIT_REASON_GRACE_MS).unref?.();
    });
  }

  /** Reject every caller still waiting on a child that is gone - see class comment. */
  private rejectStranded(): void {
    const stranded = [...this.pending.values()];
    this.pending.clear();
    for (const p of stranded) {
      clearTimeout(p.timer);
      p.reject(new Error("The sync engine stopped before it could answer."));
    }
  }

  private decideAfterCrash(code: number, rejectStartup: ((e: Error) => void) | null): void {
    const d = this.supervisor.decide(Date.now());
    if (d.oom) {
      console.error(
        `[sync-engine] exited with code ${code} out of memory (heap ceiling ${this.lastForkHeapMB ?? "default"} MB); ` +
          `${d.action}${d.action === "park" ? "" : ` pinned in ${Math.round(d.delayMs / 1000)} s`} (out of memory ${d.count} time(s))`,
      );
    } else {
      console.error(`[sync-engine] exited with code ${code}; ${d.action} (crash ${d.count} in window)`);
    }
    if (d.action === "park") {
      this.park(d.oom ? OOM_PARKED_MESSAGE : PARKED_MESSAGE, rejectStartup);
      return;
    }

    if (!this.wantRunning) {
      // Crashed while stopped. Nothing to resume; the next start() re-forks.
      this.running = false;
      rejectStartup?.(new Error(`The sync engine exited with code ${code}.`));
      return;
    }

    if (d.delayMs === 0) {
      this.restartNow();
    } else {
      // Until this fires, RPCs answer from the snapshot or are refused (rpc()),
      // so nothing forks the engine ahead of the wait.
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        this.restartNow();
      }, d.delayMs);
      this.restartTimer.unref?.();
    }

    rejectStartup?.(new Error(`The sync engine exited with code ${code}.`));
  }

  private restartNow(): void {
    if (!this.wantRunning || this.parked) return;
    this.spawn()
      .then(() => this.rpc("start", []))
      .then((reply) => {
        this.running = engineStartedFromReply(reply);
        this.replayTransientPause();
      })
      .catch((err) => {
        console.error("[sync-engine] restart failed:", errorText(err));
      });
  }

  private cancelPendingRestart(): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
  }

  // ── Retrying a parked engine ───────────────────────────────────────

  /**
   * The "Try again" button (sync:restart-engine): un-park, or skip a pending
   * restart delay, with both ladders reset. Does nothing when the engine is
   * neither parked nor waiting to restart, or within 10 s of the last press.
   */
  async restartEngine(): Promise<void> {
    const verdict = this.manualRetry.take({ parked: this.parked, restartPending: this.restartTimer !== null }, Date.now());
    if (verdict !== "retry") {
      console.log(`[sync-engine] try again ignored (${verdict})`);
      return;
    }
    this.autoRetry.rearm();
    await this.retryParked("manual");
  }

  retryAfterWake(): void {
    if (!this.parked || !this.autoRetry.takeResume()) return;
    void this.retryParked("wake").catch((err) => console.error("[sync-engine] retry after wake failed:", errorText(err)));
  }

  private async retryParked(why: "manual" | "wake" | "calm"): Promise<void> {
    if (this.exitSettling) await this.exitSettling;
    console.log(`[sync-engine] retrying (${why})${this.parked ? " a parked engine" : ""}`);
    this.supervisor.retry(why === "manual" ? "manual" : "auto");
    this.cancelPendingRestart();
    if (this.calmRetryTimer) {
      clearTimeout(this.calmRetryTimer);
      this.calmRetryTimer = null;
    }
    this.autoRetry.unparked();
    if (this.parked) {
      this.parked = false;
      this.parkedMessage = PARKED_MESSAGE;
      this.lastStatus = null;
      this.emit("status-changed", this.getStatus());
    }
    await this.start();
  }

  /** Arm the one automatic retry after six hours of normal memory pressure while parked. */
  private armCalmRetry(): void {
    if (this.calmRetryTimer) {
      clearTimeout(this.calmRetryTimer);
      this.calmRetryTimer = null;
    }
    if (!this.parked) return;
    const due = this.autoRetry.calmDueAt();
    if (due === null) return;
    this.calmRetryTimer = setTimeout(() => {
      this.calmRetryTimer = null;
      if (this.parked && this.autoRetry.takeCalm(Date.now())) {
        void this.retryParked("calm").catch((err) => console.error("[sync-engine] calm retry failed:", errorText(err)));
      }
    }, Math.max(0, due - Date.now()));
    this.calmRetryTimer.unref?.();
  }

  // ── Messaging ──────────────────────────────────────────────────────

  private post(msg: unknown): void {
    this.child?.postMessage(msg);
  }

  private handleChildMessage(msg: ChildToParent): void {
    switch (msg.t) {
      case "rpc-res": {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg.value);
        else p.reject(new Error(msg.error));
        return;
      }
      case "event": {
        if (msg.name === "status-changed") this.lastStatus = msg.data as SyncStatus;
        this.emit(msg.name, msg.data);
        return;
      }
      case "host": {
        void this.serveHostCall(msg.id, msg.method, msg.args);
        return;
      }
      default:
        return;
    }
  }

  /**
   * Answer the child's request for something only the main process can do.
   *
   * Delegates straight to `createElectronEnv()` rather than reimplementing the
   * cookie lookup and the PAC-string parsing. That matters: those two are
   * exactly the logic the in-process engine uses today, and a second copy here
   * would drift the moment either is fixed. The isolated engine and the
   * in-process engine must resolve auth and proxies identically or the
   * DOSYA_SYNC_IN_PROCESS escape hatch stops being a valid comparison.
   *
   * Always replies, including on failure: a child left waiting on a host call
   * stalls every transfer queued behind it.
   */
  private async serveHostCall(id: number, method: HostMethod, args: unknown[]): Promise<void> {
    try {
      let value: unknown;
      switch (method) {
        case "getSessionCookies":
          value = await this.env.getSessionCookies();
          break;
        case "resolveProxy":
          value = await this.env.resolveProxy(typeof args[0] === "string" ? args[0] : "");
          break;
        case "trashItem":
          // The path is the engine's own - it only ever names files inside a
          // sync root it manages - but it is still validated as a string so a
          // malformed message cannot reach shell.trashItem with `undefined`.
          if (typeof args[0] !== "string" || args[0].length === 0) throw new Error("trashItem: path required");
          await this.env.trashItem(args[0]);
          value = null;
          break;
      }
      this.post({ t: "host-res", id, ok: true, value });
    } catch (err) {
      this.post({ t: "host-res", id, ok: false, error: errorText(err) });
    }
  }

  private async rpc(method: EngineRpcMethod, args: unknown[]): Promise<unknown> {
    // An exit still being settled may end in a delayed restart; wait to know.
    if (this.exitSettling && !this.child) await this.exitSettling;
    if (this.parked) throw new Error(this.parkedMessage);
    if (this.restartTimer && !this.child) {
      const answer = answerWhileRestarting(method, this.configSnapshot);
      if (answer.kind === "value") return answer.value;
      throw new Error(answer.message);
    }
    await this.spawn();
    if (method !== "start" && method !== "stop") await this.runDeferredStart();
    return this.rawRpc(method, args);
  }

  /** One request to a child that already exists. */
  private rawRpc(method: EngineRpcMethod, args: unknown[]): Promise<unknown> {
    if (!this.child) return Promise.reject(new Error("The sync engine stopped before it could answer."));
    return new Promise((resolve, reject) => {
      const id = this.nextRpcId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`The sync engine did not answer ${method} in time.`));
      }, RPC_TIMEOUT_MS);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.post({ t: "rpc", id, method, args });
    });
  }

  /** Fire-and-forget for the void methods, so a dead child cannot throw at a
   *  caller that has no way to handle it (a tray click, a power event). */
  private send(method: EngineRpcMethod, args: unknown[]): void {
    this.rpc(method, args).catch((err) => {
      console.error(`[sync-engine] ${method} failed:`, errorText(err));
    });
  }

  // ── SyncEngineHandle ───────────────────────────────────────────────

  /**
   * Serializes start/stop so the two can never interleave.
   *
   * Logging out and back in fires stop() and start() within a millisecond.
   * Unserialized, start() would post its RPC into the child that stop() is
   * about to kill, and the exit handler would reject it as "stopped before it
   * could answer" - leaving sync dead after a perfectly ordinary re-login.
   *
   * The queued body re-reads `wantRunning` before acting, so whichever call
   * came last wins and the other becomes a no-op. That is why the flags are
   * set synchronously by the callers and only acted on in here.
   */
  private lifecycle: Promise<unknown> = Promise.resolve();

  private enqueueLifecycle<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lifecycle.then(fn, fn);
    this.lifecycle = run.catch(() => {});
    return run;
  }

  async start(): Promise<void> {
    this.wantRunning = true;
    if (this.parked) throw new Error(this.parkedMessage);
    // Flip synchronously, BEFORE the round trip. See isRunning().
    this.running = true;
    return this.enqueueLifecycle(async () => {
      if (!this.wantRunning) return; // a stop was requested after us
      // A delayed restart is pending: it starts the engine when the wait is
      // over, and forking now would skip the wait.
      if (this.restartTimer && !this.child) return;
      if (!this.child) {
        const skip = await this.forkNotNeeded();
        if (!this.wantRunning) return;
        if (skip === "no-session") {
          // Same outcome as the engine answering "no session": not running,
          // so the login cookie calls start() again.
          console.log("[sync-engine] not forked - waiting for sign-in");
          this.running = false;
          return;
        }
        if (skip === "no-pairs") {
          // Running as far as callers can tell; the first addPair (or any
          // call that needs the engine) forks and starts it.
          console.log("[sync-engine] not forked - no sync folders yet");
          this.startDeferred = true;
          return;
        }
      }
      this.startDeferred = false;
      try {
        const reply = await this.rpc("start", []);
        this.replayTransientPause();
        if (!engineStartedFromReply(reply)) {
          // Signed out: stay "not running" so the login cookie starts it.
          console.log("[sync-engine] not started yet - waiting for sign-in");
          if (this.wantRunning) this.running = false;
        }
      } catch (err) {
        this.running = false;
        throw err;
      }
      void this.refreshConfigSnapshot();
    });
  }

  async stop(): Promise<void> {
    this.wantRunning = false;
    // Same reasoning as start(): the state must be visible to any caller that
    // looks between here and the reply.
    this.running = false;
    return this.enqueueLifecycle(async () => {
      if (this.wantRunning) return; // a start was requested after us
      this.startDeferred = false;
      if (!this.child) return;
      // Its exit, and its child-process-gone, now read as a stop (and as an
      // older process once a new one is forked), never as a crash.
      this.supervisor.markStopping();
      try {
        await this.rpc("stop", []);
      } catch {
        // A stop that fails still means we are stopping; fall through to kill.
      }
      this.child?.kill();
      this.child = null;
      this.readyPromise = null;
      this.clearUptimeTimers();
      // Callers still waiting on the stopped process are answered now: its
      // late exit is not allowed to touch whatever runs next.
      this.rejectStranded();
    });
  }

  /**
   * Whether the engine is meant to be running right now.
   *
   * This tracks INTENT and flips synchronously inside start()/stop(), rather
   * than waiting for the child to confirm. That is not a shortcut, it is the
   * fix for a real bug: main's session-cookie handler does
   * `if (removed) stop() else if (!isRunning()) start()`, and logging out and
   * back in fires those two within a millisecond of each other. When stop()
   * was a round trip that only cleared the flag on reply, the login arriving
   * mid-flight saw isRunning() === true, skipped the start, and left sync
   * silently dead for the rest of the session - which is exactly the class of
   * failure the isolated engine is supposed to eliminate, not introduce.
   */
  isRunning(): boolean {
    return this.running;
  }

  getStatus(): SyncStatus {
    if (this.lastStatus) return this.lastStatus;
    const pairs = this.configSnapshot?.pairs ?? [];
    const globalPaused = this.configSnapshot?.pausedGlobally ?? false;
    return {
      ...EMPTY_STATUS,
      pairs: this.parked
        ? mergeStatusPairs([], pairs, false).map((p) => ({
            ...p,
            status: "error" as const,
            errorMessage: this.parkedMessage,
          }))
        : mergeStatusPairs([], pairs, globalPaused),
      globalPaused,
    };
  }

  /** Status ticks carry only counts; the list itself is asked for a page at a time. */
  async listConflicts(query: ConflictPageQuery): Promise<ConflictPage> {
    // No engine and no folders: there is nothing to list, and asking would
    // fork a process just to say so.
    if (!this.child && this.configSnapshot && this.configSnapshot.pairs.length === 0) return { conflicts: [], total: 0 };
    return (await this.rpc("listConflicts", [query])) as ConflictPage;
  }

  async resolveConflicts(pairIds: string[], resolution: ConflictResolution): Promise<{ queued: number }> {
    return (await this.rpc("resolveConflicts", [pairIds, resolution])) as { queued: number };
  }

  async getConfig(): Promise<SyncConfig> {
    // With no engine running, the config on disk IS the answer (the engine
    // reads the same file), so a Settings or Sync page visit does not fork.
    if (!this.child) {
      await this.snapshotReady;
      if (!this.child && this.configSnapshot) return this.configSnapshot;
    }
    let cfg: SyncConfig;
    try {
      cfg = (await this.rpc("getConfig", [])) as SyncConfig;
    } catch (err) {
      // An engine still opening its index (or busy) can miss the RPC
      // deadline. The config is a read of the file the snapshot mirrors, and
      // every write through this host refreshes the snapshot, so the last
      // known config is a correct answer rather than an error the caller has
      // to survive (Sentry 167941153: "did not answer getConfig in time").
      if (this.configSnapshot) return this.configSnapshot;
      throw err;
    }
    this.configSnapshot = cfg;
    return cfg;
  }

  async saveGlobalConfig(updates: Partial<SyncConfig>): Promise<void> {
    await this.rpc("saveGlobalConfig", [updates]);
    void this.refreshConfigSnapshot();
  }

  async addPair(pair: SyncPair): Promise<void> {
    await this.rpc("addPair", [pair]);
    void this.refreshConfigSnapshot();
  }

  async removePair(pairId: string): Promise<void> {
    await this.rpc("removePair", [pairId]);
    void this.refreshConfigSnapshot();
  }

  async updatePair(pairId: string, updates: Partial<SyncPair>): Promise<void> {
    await this.rpc("updatePair", [pairId, updates]);
    void this.refreshConfigSnapshot();
  }

  async pausePair(pairId: string): Promise<void> {
    await this.rpc("pausePair", [pairId]);
  }

  async resumePair(pairId: string): Promise<void> {
    await this.rpc("resumePair", [pairId]);
  }

  /**
   * True when no engine exists because nobody is signed in or there is
   * nothing to sync. The tray and the app menu still list the configured
   * folders when signed out, and their pause, resume and sync-now items must
   * not fork an engine that can do nothing; with no folders at all there is
   * nothing for them to act on.
   */
  private async engineNotNeededFor(method: string): Promise<boolean> {
    if (this.child) return false;
    const skip = await this.forkNotNeeded();
    if (skip === null || this.child) return false;
    console.log(`[sync-engine] ${method} ignored - ${skip === "no-session" ? "not signed in" : "no sync folders"}`);
    return true;
  }

  async pauseAll(): Promise<void> {
    if (await this.engineNotNeededFor("pauseAll")) return;
    await this.rpc("pauseAll", []);
  }

  async pauseAllFor(ms: number): Promise<void> {
    if (await this.engineNotNeededFor("pauseAllFor")) return;
    await this.rpc("pauseAllFor", [ms]);
  }

  async resumeAll(): Promise<void> {
    if (await this.engineNotNeededFor("resumeAll")) return;
    await this.rpc("resumeAll", []);
  }

  async pauseAllTransient(): Promise<void> {
    this.transientPauseWanted = true;
    // Nothing is syncing without an engine; a deferred start replays it.
    if (!this.child) return;
    await this.rpc("pauseAllTransient", []);
  }

  async resumeAllTransient(): Promise<void> {
    this.transientPauseWanted = false;
    if (!this.child) return;
    await this.rpc("resumeAllTransient", []);
  }

  syncNow(pairId: string): void {
    void this.engineNotNeededFor("syncNow").then((skip) => {
      if (!skip) this.send("syncNow", [pairId]);
    });
  }

  async resolveConflict(conflictId: string, resolution: "keep-local" | "keep-remote" | "keep-both"): Promise<void> {
    await this.rpc("resolveConflict", [conflictId, resolution]);
  }

  setAppVisible(visible: boolean): void {
    this.appVisible = visible;
    if (this.child) this.send("setAppVisible", [visible]);
  }

  notifyNetworkOnline(): void {
    if (this.child) this.send("notifyNetworkOnline", []);
  }

  notifySessionRefreshed(): void {
    if (this.child) this.send("notifySessionRefreshed", []);
  }

  async getFolderTree(workspaceId: string): Promise<RemoteFolderInfo[]> {
    return (await this.rpc("getFolderTree", [workspaceId])) as RemoteFolderInfo[];
  }

  async lookupRemote(absPath: string): Promise<DosyaItemRef | null> {
    return (await this.rpc("lookupRemote", [absPath])) as DosyaItemRef | null;
  }

  async retryFileErrors(pairId: string): Promise<void> {
    await this.rpc("retryFileErrors", [pairId]);
  }

  async clearFileErrors(pairId: string): Promise<void> {
    await this.rpc("clearFileErrors", [pairId]);
  }

  async confirmPendingDeletion(pairId: string): Promise<void> {
    await this.rpc("confirmPendingDeletion", [pairId]);
  }

  async dismissPendingDeletion(pairId: string): Promise<void> {
    await this.rpc("dismissPendingDeletion", [pairId]);
  }

  /**
   * The monitor's budget. An engine respawned after running out of memory
   * gets it capped at the critical budget (pinBelowCritical) for as long as
   * that process lives, so a calm sample cannot raise it back.
   */
  setResourceBudget(budget: ResourceBudget): void {
    this.budget = budget;
    this.autoRetry.pressure(budget.pressure, Date.now());
    if (this.parked) this.armCalmRetry();
    if (this.child) this.send("setResourceBudget", [this.effectiveBudget()]);
  }
}

/**
 * Whether loading or forking a sync engine right now would be wasted: nobody
 * is signed in, or there are no sync folders. The same rule SyncEngineHost
 * applies before forking, read fresh from disk, for the in-process engine's
 * lazy loader (lazy-sync-engine.ts). Unknown config or cookies count as needed.
 */
export async function engineNotNeeded(): Promise<"no-session" | "no-pairs" | null> {
  let config: SyncConfig;
  try {
    config = await loadConfig();
  } catch {
    return null;
  }
  let signedIn = true;
  try {
    signedIn = (await createElectronEnv().getSessionCookies()).some((c) => c.value);
  } catch {
    signedIn = true;
  }
  if (!signedIn) return "no-session";
  if (config.pairs.length === 0) return "no-pairs";
  return null;
}
