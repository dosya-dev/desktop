/**
 * The decision half of the resource monitor (resource-monitor.ts): when to
 * sample, how the machine's memory figures become one "available" number, how
 * a sample becomes a budget, and when a budget counts as changed. No electron
 * or node imports, so it runs under plain `node --test`.
 */
import {
  budgetsEqual,
  computeBudget,
  deviceTier,
  pressureFromSample,
  PressureTracker,
  type DeviceFacts,
  type PressureLevel,
  type PressureSample,
  type ResourceBudget,
} from "./resource-budget.ts";

const GiB = 1024 ** 3;

/** While someone is looking at a window or sync is moving data. */
export const SAMPLE_ACTIVE_MS = 30_000;
/** A stopped monitor that is woken samples this soon, so a stale level does not linger. */
export const SAMPLE_REARM_MS = 2_000;

export type Thermal = NonNullable<PressureSample["thermal"]>;

export interface MonitorOverrides {
  /** DOSYA_FORCE_PRESSURE: pin the pressure level, for testing. */
  pressure: PressureLevel | null;
  /** DOSYA_FORCE_TIER=low: treat this machine as low end, for testing. */
  tier: "low" | null;
}

export function readOverrides(env: Record<string, string | undefined>): MonitorOverrides {
  const p = env.DOSYA_FORCE_PRESSURE?.trim().toLowerCase();
  const t = env.DOSYA_FORCE_TIER?.trim().toLowerCase();
  return {
    pressure: p === "elevated" || p === "critical" || p === "normal" ? p : null,
    tier: t === "low" ? "low" : null,
  };
}

/** The machine as the budget should see it, with DOSYA_FORCE_TIER applied. */
export function deviceFactsFor(raw: DeviceFacts, forceTier: "low" | null): DeviceFacts {
  if (forceTier !== "low") return raw;
  const total = Number.isFinite(raw.totalMemBytes) && raw.totalMemBytes > 0 ? raw.totalMemBytes : 4 * GiB;
  const cpus = Number.isFinite(raw.cpuCount) && raw.cpuCount > 0 ? raw.cpuCount : 2;
  return { totalMemBytes: Math.min(total, 4 * GiB), cpuCount: Math.min(cpus, 4) };
}

export interface ScheduleState {
  windowVisible: boolean;
  /** Sync is transferring or scanning. False while no engine is forked. */
  syncActive: boolean;
  onBattery?: boolean;
}

/**
 * Whether a sample is worth taking at all. With no window to show it and
 * the machine on battery, a budget change has nobody to act on it soon
 * enough to pay for the wakeup - unless sync is running: the engine acts on
 * every budget change, and a sync on battery with no window is exactly when
 * its heap and transfer ceiling matter.
 */
export function shouldSample(s: ScheduleState): boolean {
  return s.windowVisible || s.syncActive || s.onBattery !== true;
}

/**
 * When to sample next, or null to stop the timer until something re-arms it
 * (a window shown, sync starting, an engine fork, a thermal or power change).
 *
 * The budget is read by windows (effects, caches) and by the engine while it
 * moves data. With no window visible and nothing syncing, nobody would use
 * the answer, so the monitor sleeps instead of waking every two minutes.
 */
export function nextSampleDelayMs(s: ScheduleState): number | null {
  if (!shouldSample(s)) return null;
  if (s.windowVisible || s.syncActive) return SAMPLE_ACTIVE_MS;
  return null;
}

/**
 * How soon a nudge should sample, or null to leave the timer alone. A timer
 * that is already armed already samples within SAMPLE_ACTIVE_MS, so a nudge
 * then changes nothing: status ticks nudge on every change while sync runs,
 * and re-arming on each one used to keep the monitor waking every 2 s.
 */
export function nudgeDelayMs(timerArmed: boolean): number | null {
  return timerArmed ? null : SAMPLE_REARM_MS;
}

/**
 * The whole app's resident memory, in bytes. app.getAppMetrics() reports
 * workingSetSize in KB and lists every process: main, renderers, GPU, and
 * the sync engine's utility process.
 */
export function sumWorkingSetBytes(metrics: readonly { memory?: { workingSetSize?: number } }[]): number {
  let kb = 0;
  for (const m of metrics) {
    const ws = m.memory?.workingSetSize;
    if (typeof ws === "number" && Number.isFinite(ws) && ws > 0) kb += ws;
  }
  return kb * 1024;
}

export function normalizeThermal(x: unknown): Thermal | undefined {
  return x === "nominal" || x === "fair" || x === "serious" || x === "critical" || x === "unknown" ? x : undefined;
}

/** Electron's process.getSystemMemoryInfo(): every figure in KB, some per platform. */
export interface SystemMemoryInfoKB {
  total?: number;
  free?: number;
  /** Linux: MemAvailable. */
  available?: number;
  /** macOS: file-backed pages (Activity Monitor's "Cached Files"). */
  fileBacked?: number;
  /** macOS: purgeable pages the system may drop under pressure. */
  purgeable?: number;
}

const kbToBytes = (n: unknown): number => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n * 1024 : 0);

/**
 * Memory the system could give out without swapping, in bytes.
 *
 * - macOS: free + file-backed + purgeable. `free` alone is only never-used
 *   pages; the kernel keeps nearly all spare memory as file cache, which it
 *   drops the moment anything asks. 70 MB free with 2 GB of file cache is a
 *   machine with ~2 GB to spare. This matches what Activity Monitor shows as
 *   physical memory minus "Memory Used".
 * - Linux: MemAvailable, the kernel's own estimate; MemFree when it is
 *   missing (kernels before 3.14).
 * - Windows: `free` is ullAvailPhys, which already includes the standby list
 *   (the file cache).
 *
 * Falls back to `fallbackBytes` (os.freemem()) when the info is missing.
 */
export function availableMemoryBytes(info: SystemMemoryInfoKB | null | undefined, platform: string, fallbackBytes: number): number {
  if (!info) return fallbackBytes;
  const free = kbToBytes(info.free);
  let avail: number;
  if (platform === "darwin") avail = free + kbToBytes(info.fileBacked) + kbToBytes(info.purgeable);
  else if (platform === "linux") avail = kbToBytes(info.available) || free;
  else avail = free;
  if (avail <= 0) return fallbackBytes;
  const total = kbToBytes(info.total);
  return total > 0 ? Math.min(avail, total) : avail;
}

export interface MonitorSample {
  appWorkingSetBytes: number;
  /** availableMemoryBytes(), not os.freemem(). */
  availableMemBytes: number;
  onBattery?: boolean;
  thermal?: Thermal;
}

export interface Observation {
  budget: ResourceBudget;
  /** The level this one sample alone points at, before hysteresis. */
  instant: PressureLevel;
  /** True when the budget differs from the one before this sample. */
  changed: boolean;
}

/**
 * Turns samples into budgets. Escalation is immediate and relaxing waits for
 * a few calm samples (PressureTracker), so the budget changes a handful of
 * times a day at most instead of flapping every sample.
 */
export class BudgetController {
  readonly facts: DeviceFacts;
  private readonly overrides: MonitorOverrides;
  private readonly tracker: PressureTracker;
  private current: ResourceBudget;

  constructor(rawFacts: DeviceFacts, overrides: MonitorOverrides, relaxAfter = 3) {
    this.facts = deviceFactsFor(rawFacts, overrides.tier);
    this.overrides = overrides;
    this.tracker = new PressureTracker(relaxAfter);
    this.current = computeBudget(this.facts, overrides.pressure ?? "normal");
  }

  get budget(): ResourceBudget {
    return this.current;
  }

  observe(sample: MonitorSample): Observation {
    const instant = pressureFromSample({
      availableMemBytes: sample.availableMemBytes,
      totalMemBytes: this.facts.totalMemBytes,
      appWorkingSetBytes: sample.appWorkingSetBytes,
      tier: deviceTier(this.facts),
      onBattery: sample.onBattery,
      thermal: sample.thermal,
    });
    const level = this.overrides.pressure ?? this.tracker.push(instant);
    const next = computeBudget(this.facts, level);
    const changed = !budgetsEqual(next, this.current);
    if (changed) this.current = next;
    // No HTTP cache clear under pressure (it used to run every ten minutes
    // at critical): Chromium's HTTP cache is on disk, so clearing it frees
    // disk, not memory, and every thumbnail and page asset is downloaded and
    // decoded again afterwards, which costs memory. Chromium already drops
    // its in-memory caches on the OS's own memory-pressure signal.
    return { budget: this.current, instant, changed };
  }
}

const MB = 1024 * 1024;

/** One log line describing a budget and the sample that produced it. */
export function describeBudget(b: ResourceBudget, sample?: MonitorSample): string {
  const parts = [
    `tier=${b.tier}`,
    `pressure=${b.pressure}`,
    `engineHeap=${b.engineHeapMB}MB`,
    `transfers<=${b.transferCeiling}`,
    `reduceEffects=${b.reduceEffects}`,
  ];
  if (sample) {
    parts.push(`app=${Math.round(sample.appWorkingSetBytes / MB)}MB`, `avail=${Math.round(sample.availableMemBytes / MB)}MB`);
    if (sample.thermal && sample.thermal !== "unknown") parts.push(`thermal=${sample.thermal}`);
    if (sample.onBattery) parts.push("battery");
  }
  return parts.join(" ");
}

/** Below this a heap ceiling would starve the engine; the budget is ignored instead. */
export const MIN_ENGINE_HEAP_MB = 128;

/**
 * execArgv for a new sync engine process: the budget's V8 heap ceiling, when
 * known.
 *
 * It has to travel inside --js-flags. A bare --max-old-space-size in a
 * utility process's execArgv is accepted and silently ignored, because V8 is
 * already set up by the time Node reads its options (measured on Electron
 * 43.4: the engine reported a 4192 MB limit either way). Through --js-flags it
 * reaches V8 before the heap exists; 650 MB of old space measured as a
 * 746 MB heap_size_limit, the rest being the young generation.
 */
export function engineExecArgv(budget: Pick<ResourceBudget, "engineHeapMB"> | null): string[] {
  const mb = budget?.engineHeapMB;
  if (typeof mb !== "number" || !Number.isFinite(mb) || mb < MIN_ENGINE_HEAP_MB) return [];
  return [`--js-flags=--max-old-space-size=${Math.round(mb)}`];
}
