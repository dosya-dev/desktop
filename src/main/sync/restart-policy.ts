/**
 * How the supervisor reacts when the isolated sync engine dies.
 *
 * The whole point of Phase 6 is that an engine crash is survivable, so the
 * default answer is "restart it". The exception is an engine that cannot boot
 * at all - a corrupt index, a failed migration, a bad build - which would
 * otherwise fork in a tight loop and burn a core for as long as the app is
 * open. Three crashes inside a minute is the line: past it the engine is
 * parked and the failure is shown to the user instead of hidden behind an
 * infinite retry.
 *
 * This is pure arithmetic with an injected clock, deliberately: the escalation
 * ladder is the part most likely to be wrong, and it should be provable without
 * forking a process or waiting a real minute.
 *
 * Leaf module: no imports, because `node --test` strips types only and a
 * directly-loaded test module cannot pull values from its siblings.
 */

export interface RestartDecision {
  action: "restart" | "park";
  /** Milliseconds to wait before re-forking. 0 for the first crash. */
  delayMs: number;
  /** Crashes counted inside the window, including this one. */
  recentCrashes: number;
}

export const CRASH_WINDOW_MS = 60_000;
export const MAX_CRASHES_IN_WINDOW = 3;

/**
 * Indexed by crash number within the window. The first crash restarts at once
 * because the overwhelmingly common case is a one-off (an OOM on a huge tree,
 * a driver hiccup) and making the user wait for that would be gratuitous.
 */
export const RESTART_DELAYS_MS = [0, 1_000, 5_000];

/** How long a child must stay up before its run counts as healthy. */
export const HEALTHY_AFTER_MS = 60_000;

export class RestartPolicy {
  private crashes: number[] = [];
  private isParked = false;

  /**
   * Record a crash and decide what to do about it.
   *
   * @param now - injected clock so tests never sleep.
   */
  recordCrash(now: number): RestartDecision {
    if (this.isParked) {
      return { action: "park", delayMs: 0, recentCrashes: this.crashes.length };
    }

    // Drop anything that has aged out before counting. A crash exactly
    // CRASH_WINDOW_MS old is outside the window, not on its edge.
    this.crashes = this.crashes.filter((t) => now - t < CRASH_WINDOW_MS);
    this.crashes.push(now);

    const recentCrashes = this.crashes.length;
    if (recentCrashes >= MAX_CRASHES_IN_WINDOW) {
      this.isParked = true;
      return { action: "park", delayMs: 0, recentCrashes };
    }

    const rung = Math.min(recentCrashes - 1, RESTART_DELAYS_MS.length - 1);
    return { action: "restart", delayMs: RESTART_DELAYS_MS[rung]!, recentCrashes };
  }

  /**
   * Mark the current run healthy, clearing the ladder.
   *
   * Without this an app left open for a week would accumulate three unrelated
   * crashes and park itself, which is not what "three crashes in a minute"
   * means. Deliberately does NOT un-park: a parked engine never ran long
   * enough to earn this call, so reaching it in that state would be a bug
   * worth keeping visible rather than papering over.
   */
  recordHealthy(_now: number): void {
    if (this.isParked) return;
    this.crashes = [];
  }

  get parked(): boolean {
    return this.isParked;
  }

  /** Full reset, for an explicit user-driven retry. */
  reset(): void {
    this.crashes = [];
    this.isParked = false;
  }
}

// ── Out of memory ───────────────────────────────────────────────────

/**
 * An engine that runs out of memory is not a one-off crash: the next fork gets
 * the same heap ceiling and the same tree, and dies the same way. The crash
 * ladder above cannot see that, because the engine usually runs well past
 * HEALTHY_AFTER_MS before it fills its heap, so recordHealthy() wipes every
 * crash and the engine restarts forever. Out-of-memory exits get their own
 * ladder:
 *
 *   1st  respawn at once, pinned to the critical-pressure budget
 *   2nd  wait 5 minutes, respawn pinned
 *   3rd  wait 30 minutes, respawn pinned
 *   4th  park, and say so
 *
 * Uptime forgives the count one step at a time: each OOM_DECAY_AFTER_MS of
 * continuous uptime takes one off. It never resets to zero in one go, because
 * a slow leak that fills the heap every 31 minutes used to earn a full reset
 * from a 30 minute run and so never parked. A leak now needs more than six
 * hours per death to stay off the park, which is at most four respawns a day.
 */
export const OOM_RESTART_DELAYS_MS = [0, 5 * 60_000, 30 * 60_000];
export const MAX_OOMS = OOM_RESTART_DELAYS_MS.length + 1;
/** Continuous uptime that takes one out-of-memory exit off the count. */
export const OOM_DECAY_AFTER_MS = 6 * 60 * 60_000;

export interface OomDecision {
  action: "restart-pinned" | "park";
  delayMs: number;
  /** Out-of-memory exits counted, including this one. */
  ooms: number;
}

export class OomLadder {
  private count = 0;
  private isParked = false;

  recordOom(): OomDecision {
    if (this.isParked) return { action: "park", delayMs: 0, ooms: this.count };
    this.count++;
    if (this.count >= MAX_OOMS) {
      this.isParked = true;
      return { action: "park", delayMs: 0, ooms: this.count };
    }
    return { action: "restart-pinned", delayMs: OOM_RESTART_DELAYS_MS[this.count - 1]!, ooms: this.count };
  }

  /** One OOM_DECAY_AFTER_MS of continuous uptime: one exit forgiven. */
  recordHealthyPeriod(): void {
    if (this.isParked) return;
    if (this.count > 0) this.count--;
  }

  get ooms(): number {
    return this.count;
  }

  get parked(): boolean {
    return this.isParked;
  }

  /** Full reset, for an explicit retry. */
  reset(): void {
    this.count = 0;
    this.isParked = false;
  }

  /**
   * Un-park for an automatic retry without forgetting the history: one exit
   * comes off the count, but at least one stays on it, so the retried engine
   * is forked pinned and one more out-of-memory exit parks it again.
   */
  softReset(): void {
    this.isParked = false;
    if (this.count > 0) this.count = Math.max(1, this.count - 1);
  }
}

/** Chromium's out-of-memory exception code on Windows (kOomExceptionCode). */
const WIN_OOM_EXIT_CODES = new Set([0xe0000008, 0xe0000008 - 0x1_0000_0000]);

/**
 * V8's own fatal lines, matched only at the START of a stderr line. The engine
 * logs file names to stderr too, and a file called "JavaScript heap out of
 * memory.html" must not count as the heap filling up.
 *
 * - `OOM error in V8: Reached heap limit ...` is what Electron 43.4's utility
 *   process prints on macOS (measured).
 * - `FATAL ERROR: ... Allocation failed - JavaScript heap out of memory` is
 *   Node's form; other FATAL ERRORs are not out of memory, hence the tail.
 * - `<--- Last few GCs --->` heads the GC trace V8 prints just before dying.
 */
const V8_OOM_LINE = /^(?:OOM error in V8:|<--- Last few GCs --->|FATAL ERROR: .*(?:Allocation failed|out of memory|heap limit))/i;

export function stderrLineSaysOutOfMemory(line: string): boolean {
  return V8_OOM_LINE.test(line);
}

/** A V8 line counts only if it came this close before the exit. */
export const OOM_STDERR_WINDOW_MS = 5_000;
/** Longest partial line kept between chunks; the prefix is all that matters. */
const MAX_CARRY = 4096;

/**
 * Watches one engine process's stderr for V8's out-of-memory lines. Chunks
 * split lines anywhere, so the unfinished last line is carried into the next
 * chunk; it always starts at a line start, which is what keeps the match
 * anchored.
 */
export class OomStderrWatch {
  private carry = "";
  private lastSeenAt: number | null = null;

  push(text: string, now: number): void {
    const lines = (this.carry + text).split("\n");
    this.carry = lines.pop()!.slice(0, MAX_CARRY);
    // The final V8 line may never get its newline before the process dies.
    for (const line of [...lines, this.carry]) {
      if (stderrLineSaysOutOfMemory(line.replace(/\r$/, ""))) this.lastSeenAt = now;
    }
  }

  /** Whether a V8 out-of-memory line came within OOM_STDERR_WINDOW_MS before `exitAt`. */
  sawOomBefore(exitAt: number): boolean {
    if (this.lastSeenAt === null) return false;
    if (exitAt - this.lastSeenAt > OOM_STDERR_WINDOW_MS) {
      this.lastSeenAt = null;
      return false;
    }
    return true;
  }
}

/**
 * Whether Electron's child-process-gone says out of memory.
 *
 * `oom` is what Chromium reports where it can tell: Windows (the exit code is
 * kOomExceptionCode) and ChromeOS. On Linux an OOM-killer SIGKILL is NOT
 * `oom`: Chromium's GetTerminationStatus (base/process/kill_posix.cc) maps
 * SIGKILL to TERMINATION_STATUS_PROCESS_WAS_KILLED_BY_OOM only under
 * IS_CHROMEOS; everywhere else SIGKILL, SIGTERM and SIGINT are
 * PROCESS_WAS_KILLED, which Electron names `killed` ("Process was sent a
 * SIGTERM or otherwise killed externally", Electron's app docs). A `killed`
 * we did not ask for is therefore treated as a crash (the crash ladder), not
 * as out of memory: it may be the OOM killer, but it may as well be a user's
 * kill, and the name alone cannot tell. A V8 heap-limit abort arrives as
 * `crashed` on macOS and Linux, so the exit code and stderr count too.
 */
export function isOutOfMemoryExit(e: { reason?: string | null; exitCode?: number | null; stderrSawOom?: boolean }): boolean {
  if (e.reason === "oom") return true;
  if (e.stderrSawOom) return true;
  if (e.reason === "crashed" && typeof e.exitCode === "number" && WIN_OOM_EXIT_CODES.has(e.exitCode)) return true;
  return false;
}

// ── The supervisor's decisions ──────────────────────────────────────

/** How long an exited engine's child-process-gone may still arrive and be matched to it. */
export const GONE_MATCH_MS = 5_000;

export type ExitVerdict =
  /** An older engine process; the current one is not affected. */
  | "stale"
  /** An engine we stopped on purpose. */
  | "stopped"
  /** The current engine died; decide() once child-process-gone has had its moment. */
  | "settle";

export type CrashDecision =
  | { action: "restart"; delayMs: number; oom: boolean; count: number }
  | { action: "park"; oom: boolean; count: number };

/**
 * Every decision the engine host makes about its child processes, with an
 * injected clock and no process in sight, so each one is unit-tested.
 *
 * Each fork gets a generation. Events from an older process (a late exit, its
 * child-process-gone, stderr, messages) are told apart and ignored, so the
 * process stop() killed cannot mark its replacement as out of memory or
 * crashed. child-process-gone carries no pid, so it is matched by elimination:
 * an older process still owed one takes it first.
 */
export class EngineSupervisor {
  readonly crashes = new RestartPolicy();
  readonly oom = new OomLadder();
  private gen = 0;
  private stderr = new OomStderrWatch();
  private goneSaidOom = false;
  private goneSeen = false;
  private exitAt: number | null = null;
  /** Processes stopped on purpose, and whether their child-process-gone came yet. */
  private stopped = new Map<number, { goneSeen: boolean }>();
  /** Processes that exited before their child-process-gone. */
  private owedGone: { gen: number; at: number }[] = [];
  /** A manual retry after an out-of-memory park: the next fork stays pinned. */
  private pinNextFork = false;
  /** Forks that have not reported ready yet. */
  private awaitingReady = new Set<number>();

  get generation(): number {
    return this.gen;
  }

  isCurrent(gen: number): boolean {
    return gen === this.gen;
  }

  /**
   * A new process is about to be forked. It runs pinned to the critical
   * budget whenever any out-of-memory exit is still on the count, however it
   * came to be forked: a crash restart, a stop and start, a sign-out and in.
   */
  fork(): { gen: number; pinned: boolean } {
    this.gen++;
    this.stderr = new OomStderrWatch();
    this.goneSaidOom = false;
    this.goneSeen = false;
    this.exitAt = null;
    this.awaitingReady.clear();
    this.awaitingReady.add(this.gen);
    const pinned = this.oom.ooms > 0 || this.pinNextFork;
    this.pinNextFork = false;
    return { gen: this.gen, pinned };
  }

  /** The process `gen` reported ready. */
  ready(gen: number): void {
    this.awaitingReady.delete(gen);
  }

  /**
   * ENGINE_READY_TIMEOUT_MS passed since `gen` was forked. True when it is
   * still the current process and never reported ready: it is hung and must
   * be killed, and its exit then goes through the crash ladder like any other.
   */
  readyTimedOut(gen: number): boolean {
    return gen === this.gen && this.awaitingReady.has(gen);
  }

  stderrData(gen: number, text: string, now: number): void {
    if (gen === this.gen) this.stderr.push(text, now);
  }

  /** The current process is being stopped on purpose. */
  markStopping(): void {
    if (this.gen > 0 && !this.stopped.has(this.gen)) this.stopped.set(this.gen, { goneSeen: false });
  }

  /**
   * Electron's child-process-gone for an engine process. Returns true when it
   * was matched to the current process.
   */
  childGone(details: { reason?: string | null; exitCode?: number | null }, now: number): boolean {
    this.owedGone = this.owedGone.filter((e) => now - e.at <= GONE_MATCH_MS);
    const older = this.owedGone.findIndex((e) => e.gen !== this.gen);
    if (older >= 0) {
      this.owedGone.splice(older, 1);
      return false;
    }
    // A process stopped on purpose may report before its exit does.
    for (const s of this.stopped.values()) {
      if (!s.goneSeen) {
        s.goneSeen = true;
        return false;
      }
    }
    const own = this.owedGone.findIndex((e) => e.gen === this.gen);
    if (own >= 0) this.owedGone.splice(own, 1);
    this.goneSeen = true;
    if (isOutOfMemoryExit(details)) this.goneSaidOom = true;
    return true;
  }

  /**
   * A process exited. Chromium sends no child-process-gone for a clean exit
   * (code 0), so such a process is owed nothing: kept on the owed list, it
   * would take the next process's gone, an out-of-memory one included.
   */
  childExit(gen: number, now: number, exitCode: number | null = null): ExitVerdict {
    this.owedGone = this.owedGone.filter((e) => now - e.at <= GONE_MATCH_MS);
    const owe = exitCode !== 0;
    this.awaitingReady.delete(gen);
    const stop = this.stopped.get(gen);
    if (stop) {
      this.stopped.delete(gen);
      if (!stop.goneSeen && owe) this.owedGone.push({ gen, at: now });
      return "stopped";
    }
    if (gen !== this.gen) {
      if (owe) this.owedGone.push({ gen, at: now });
      return "stale";
    }
    if (!this.goneSeen && owe) this.owedGone.push({ gen, at: now });
    this.exitAt = now;
    return "settle";
  }

  /** Whether the exit being settled was an out-of-memory death. */
  exitWasOom(): boolean {
    if (this.goneSaidOom) return true;
    return this.exitAt !== null && this.stderr.sawOomBefore(this.exitAt);
  }

  /** What to do about the current process's exit, once its reason has had time to arrive. */
  decide(now: number): CrashDecision {
    if (this.exitWasOom()) {
      this.goneSaidOom = false;
      const d = this.oom.recordOom();
      return d.action === "park"
        ? { action: "park", oom: true, count: d.ooms }
        : { action: "restart", delayMs: d.delayMs, oom: true, count: d.ooms };
    }
    const d = this.crashes.recordCrash(now);
    return d.action === "park"
      ? { action: "park", oom: false, count: d.recentCrashes }
      : { action: "restart", delayMs: d.delayMs, oom: false, count: d.recentCrashes };
  }

  /** The process `gen` has been up HEALTHY_AFTER_MS. */
  healthyMinute(gen: number, now: number): void {
    if (gen === this.gen) this.crashes.recordHealthy(now);
  }

  /** The process `gen` has been up another OOM_DECAY_AFTER_MS. */
  healthyPeriod(gen: number): void {
    if (gen === this.gen) this.oom.recordHealthyPeriod();
  }

  /**
   * Retry a parked engine. A manual retry (the user pressed "Try again")
   * starts both ladders over, but the first fork after an out-of-memory park
   * stays pinned. An automatic retry (wake, calm hours) keeps the
   * out-of-memory history (OomLadder.softReset), so a hopeless engine parks
   * again after one more exit instead of walking the whole ladder each time.
   */
  retry(kind: "manual" | "auto" = "manual"): void {
    this.crashes.reset();
    if (kind === "auto") {
      this.oom.softReset();
      return;
    }
    const hadOom = this.oom.parked || this.oom.ooms > 0;
    this.oom.reset();
    this.pinNextFork = hadOom;
  }
}

/** How long a forked engine has to report ready before it is killed as hung. */
export const ENGINE_READY_TIMEOUT_MS = 60_000;

/** The shortest gap between two "Try again" presses that both act. */
export const MANUAL_RETRY_COOLDOWN_MS = 10_000;

/**
 * Whether a "Try again" should act: only on a parked engine or one waiting
 * out a restart delay, and not more than once per MANUAL_RETRY_COOLDOWN_MS.
 */
export class ManualRetryGate {
  private lastAt: number | null = null;

  take(state: { parked: boolean; restartPending: boolean }, now: number): "retry" | "not-needed" | "cooldown" {
    if (!state.parked && !state.restartPending) return "not-needed";
    if (this.lastAt !== null && now - this.lastAt < MANUAL_RETRY_COOLDOWN_MS) return "cooldown";
    this.lastAt = now;
    return "retry";
  }
}

/** What an RPC is told while a delayed restart is pending. */
export const RESTARTING_MESSAGE = "Sync is restarting after a problem. Try again in a few minutes.";

export type RestartingAnswer = { kind: "value"; value: unknown } | { kind: "reject"; message: string };

/**
 * An RPC that arrives while the engine is waiting out a restart delay must
 * not fork it early: that skipped the out-of-memory waits entirely. What can
 * be answered without an engine is; the rest is refused, plainly.
 */
export function answerWhileRestarting(method: string, configSnapshot: unknown): RestartingAnswer {
  switch (method) {
    case "getConfig":
      return configSnapshot ? { kind: "value", value: configSnapshot } : { kind: "reject", message: RESTARTING_MESSAGE };
    case "listConflicts":
      return { kind: "value", value: { conflicts: [], total: 0 } };
    case "resolveConflicts":
      return { kind: "value", value: { queued: 0 } };
    default:
      return { kind: "reject", message: RESTARTING_MESSAGE };
  }
}

// ── Retrying a parked engine on its own ─────────────────────────────

/** Normal memory pressure for this long earns a parked engine one more try. */
export const AUTO_RETRY_CALM_MS = 6 * 60 * 60_000;

/** Continuous uptime after a retry that re-arms the automatic retries. */
export const AUTO_RETRY_REARM_AFTER_MS = OOM_DECAY_AFTER_MS;

/**
 * A parked engine stays parked until someone presses "Try again", with two
 * automatic exceptions: waking from sleep, and six hours of normal memory
 * pressure. Each fires once. They come back only after AUTO_RETRY_REARM_AFTER_MS
 * of continuous uptime (uptime()) or a manual retry (rearm()), so an engine
 * that keeps running out of memory is not re-forked every time the lid opens.
 */
export class AutoRetryGate {
  private parkedAt: number | null = null;
  private resumeUsed = false;
  private calmUsed = false;
  private normalSince: number | null = null;

  parked(now: number): void {
    this.parkedAt = now;
  }

  /** No longer parked (a retry is under way). */
  unparked(): void {
    this.parkedAt = null;
  }

  /** The user retried: both automatic retries are available again. */
  rearm(): void {
    this.resumeUsed = false;
    this.calmUsed = false;
  }

  /** The running engine has been up `upForMs` without a break. */
  uptime(upForMs: number): void {
    if (upForMs >= AUTO_RETRY_REARM_AFTER_MS) this.rearm();
  }

  pressure(level: string, now: number): void {
    if (level === "normal") {
      if (this.normalSince === null) this.normalSince = now;
    } else {
      this.normalSince = null;
    }
  }

  /** The machine woke from sleep: true when that should retry now. */
  takeResume(): boolean {
    if (this.parkedAt === null || this.resumeUsed) return false;
    this.resumeUsed = true;
    return true;
  }

  /** When six calm hours will have passed while parked, or null. */
  calmDueAt(): number | null {
    if (this.parkedAt === null || this.calmUsed || this.normalSince === null) return null;
    return Math.max(this.parkedAt, this.normalSince) + AUTO_RETRY_CALM_MS;
  }

  /** True once, when the calm retry is due at `now`. */
  takeCalm(now: number): boolean {
    const due = this.calmDueAt();
    if (due === null || now < due) return false;
    this.calmUsed = true;
    return true;
  }
}
